package com.phoneremote

import android.app.*
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import okhttp3.*
import okio.ByteString
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class ConnectionForegroundService : Service() {

    companion object {
        /**
         * JPEG-over-WebSocket streaming of the screen/camera — switched OFF:
         * both stream over WebRTC only (direct, or via our TURN relay incl.
         * TLS/443), and a dropped call is repaired/retried as WebRTC. Set true
         * to bring back JPEG as the fallback. Screenshots are unaffected.
         * Pairs with JPEG_FALLBACK in client/src/hooks/useRtcStream.js.
         */
        const val JPEG_FALLBACK = false

        var instance: ConnectionForegroundService? = null
        var onMessage: ((String) -> Unit)? = null
        const val NOTIF_ID = 3
        const val NOTIF_ID_PROMPT = 4

        // Must match the server's FRAME_ACK byte for byte.
        private const val FRAME_ACK = """{"type":"fa"}"""
        private const val FRAME_WINDOW = 2
        private const val FRAME_ACK_STALL_MS = 1500L
        private const val DEFAULT_FRAME_QUALITY = 40
        private const val MIN_FRAME_QUALITY = 20
        private const val MAX_FRAME_QUALITY = 55
        const val CHANNEL_ID = "connection"
        const val PREFS_NAME = "PhoneRemotePrefs"
        const val ACTION_STOP = "com.phoneremote.STOP_SERVICE"
        const val ACTION_REQUEST_PROJECTION = "com.phoneremote.REQUEST_PROJECTION"
    }

    private val handler = Handler(Looper.getMainLooper())
    private var client: OkHttpClient? = null
    private var ws: WebSocket? = null
    // Incoming uploads stream straight to a .part file on disk — buffering a
    // big file in memory (the old MutableList<Byte>) crushed the heap and GC
    // on 20MB+ transfers, stalling chunk acks past the sender's timeout.
    private class UploadSession(val tmp: java.io.File, val finalPath: String, val stream: java.io.OutputStream) {
        var nextIndex = 0  // next chunk index we expect — makes re-sends idempotent
    }
    private val uploadSessions = mutableMapOf<String, UploadSession>()

    // Request id -> the encrypted line it came over: the answer goes back the same way.
    private val askedSealed: MutableMap<String, E2e.Session> = java.util.Collections.synchronizedMap(
        object : LinkedHashMap<String, E2e.Session>() {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, E2e.Session>?) = size > 256
        })

    // What this build can do. The server hears it at registration, a paired AI helper over its own line.
    private val CAPS = listOf(
        "control_ack", "device_status", "ui_tree",
        "list_apps", "contacts", "open_url", "open_url_package", "notifications", "paste", "uninstall_app", "app_sizes", "app_settings", "app_usage", "open_settings", "open_file", "share_file", "clipboard", "set_clipboard", "replace_text", "set_volume", "pinch",
        "frame_ack", "webrtc_screen", "webrtc_camera",
        "file_media", "e2e1",
    )

    /** The AI tools' requests, from the server or from a paired helper. */
    private fun handleCommand(json: JSONObject): Boolean {
        when (json.optString("type")) {
            "open_app" -> handleOpenApp(json)
            "device_status" -> handleDeviceStatus(json)
            "ui_tree" -> handleUiTree(json)
            "list_apps" -> handleListApps(json)
            "contacts" -> handleContacts(json)
            "open_url" -> handleOpenUrl(json)
            "clipboard" -> handleClipboard(json)
            "set_clipboard" -> handleSetClipboard(json)
            "set_volume" -> handleSetVolume(json)
            "notifications" -> handleNotifications(json)
            "uninstall_app" -> handleUninstallApp(json)
            "open_settings" -> handleOpenSettings(json)
            "open_file" -> handleOpenFile(json)
            "share_file" -> handleShareFile(json)
            "open_app_settings" -> handleOpenAppSettings(json)
            else -> return false
        }
        return true
    }
    private val uploadTouchedAt = mutableMapOf<String, Long>()  // guarded by synchronized(uploadSessions)
    private val cancelledDownloads = java.util.Collections.synchronizedSet(mutableSetOf<String>())
    private val plainAcked = java.util.concurrent.ConcurrentHashMap<String, Int>() // as E2e.Session.acked, for unencrypted downloads
    private var _cameraFront = true
    private var locationManager: LocationManager? = null
    private val locationListener = object : LocationListener {
        override fun onLocationChanged(loc: Location) {
            val json = JSONObject().apply {
                put("type", "location")
                put("lat", loc.latitude)
                put("lng", loc.longitude)
                put("accuracy", loc.accuracy)
                put("altitude", loc.altitude)
                if (loc.hasSpeed()) put("speed", loc.speed)
                put("timestamp", System.currentTimeMillis())
            }
            E2e.confirmedSessions().forEach { sealTo(it, json.toString()) }
            send(json.toString()) // dropped when a browser is paired
        }
        @Deprecated("Deprecated in API level 29")
        override fun onStatusChanged(p: String?, s: Int, e: Bundle?) {}
    }

    var serverUrl = ""
        private set
    private var token = ""
    private var deviceId = ""
    private var screenW = 0
    private var screenH = 0
    private var model = "Android"
    private var authFailed = false

    private var lastCameraFrameMs = 0L
    // The browser asked for the screen stream and hasn't cancelled. Checked
    // when the permission dialog returns, so a Stop pressed while the dialog
    // was open still wins.
    var streamRequested = false
    private var reconnectDelay = 1L
    private var reconnectRunnable: Runnable? = null
    var isAlive = false
        private set

    private val prefs: SharedPreferences by lazy {
        getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        E2e.init(this)
        createChannel()
        client = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.SECONDS)
            // OkHttp fails the socket if a ping's pong hasn't arrived by the next
            // ping. At 3s, one slow round-trip on mobile data (or a pong queued
            // behind frame/file traffic) dropped a healthy connection every few
            // minutes. The server's own 15s heartbeat still reaps dead sockets.
            .pingInterval(10, TimeUnit.SECONDS)
            // Nagle would hold back the tail of every frame until the previous
            // segment is acked — up to a full round-trip of added latency.
            .socketFactory(NoDelaySocketFactory())
            .build()
        watchNetworkChanges()
    }

    // ── Network switch (Wi-Fi ↔ cellular) ────────────────────────────────────
    // The old socket is dead the moment the default network changes, but OkHttp
    // only notices at the next missed ping (10-20s). Reconnect right away: the
    // server sees the phone re-register and tells watching browsers to ICE-
    // restart their WebRTC peers, so video recovers in seconds.
    private var netCallback: android.net.ConnectivityManager.NetworkCallback? = null
    private var currentNetwork: android.net.Network? = null

    private fun watchNetworkChanges() {
        val cm = getSystemService(CONNECTIVITY_SERVICE) as android.net.ConnectivityManager
        val cb = object : android.net.ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: android.net.Network) {
                handler.post {
                    val previous = currentNetwork
                    currentNetwork = network
                    // First callback is just the current network; only a change counts.
                    if (previous == null || previous == network) return@post
                    if (authFailed || serverUrl.isEmpty()) return@post
                    android.util.Log.i("PhoneRemote", "network changed → reconnecting now")
                    reconnectDelay = 1
                    doConnect()
                }
            }
        }
        try {
            cm.registerDefaultNetworkCallback(cb)
            netCallback = cb
        } catch (e: Exception) {
            android.util.Log.e("PhoneRemote", "network callback unavailable: $e")
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            prefs.edit().remove("url").remove("token").apply()
            onMessage?.invoke("""{"type":"_service_stopped"}""")
            stopService(Intent(this, CameraForegroundService::class.java))
            // Capture itself is stopped in onDestroy. Pre-14 the token is kept,
            // so the next connect needs no permission dialog.
            stopSelf()
            return START_NOT_STICKY
        }

        val url    = intent?.getStringExtra("url")    ?: prefs.getString("url", "") ?: ""
        val status = intent?.getStringExtra("status") ?: "Connecting..."
        model    = intent?.getStringExtra("model") ?: prefs.getString("model", "Android") ?: "Android"
        token    = intent?.getStringExtra("token")?.ifEmpty { null } ?: Secrets.open(prefs.getString("token", "") ?: "")
        deviceId = intent?.getStringExtra("deviceId")?.ifEmpty { null } ?: prefs.getString("deviceId", "") ?: ""
        authFailed = false

        // Always use real display dimensions from WindowManager.
        // Flutter's physicalSize excludes the navigation bar (~132 px on this device),
        // which would make the bottom of the screen unreachable for touch input.
        val wm = getSystemService(Context.WINDOW_SERVICE) as android.view.WindowManager
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
            val bounds = wm.currentWindowMetrics.bounds
            screenW = bounds.width()
            screenH = bounds.height()
        } else {
            val realSize = android.graphics.Point()
            @Suppress("DEPRECATION")
            wm.defaultDisplay.getRealSize(realSize)
            screenW = realSize.x
            screenH = realSize.y
        }

        if (url.isNotEmpty()) {
            prefs.edit()
                .putString("url", url)
                .putString("token", Secrets.seal(token))
                .putString("deviceId", deviceId)
                .putInt("screenW", screenW)
                .putInt("screenH", screenH)
                .putString("model", model)
                .apply()
        }

        showForeground(status, url)

        if (url.isNotEmpty()) {
            if (url != serverUrl || !isAlive) {
                serverUrl = url
                doConnect()
            }
        }

        return START_STICKY
    }

    // ── WebSocket ─────────────────────────────────────────────────────────────

    private fun doConnect() {
        cancelReconnect()
        ws?.close(1000, "reconnecting")
        ws = null
        if (serverUrl.isEmpty()) return

        val wsUrl = serverUrl.replaceFirst(Regex("^http"), "ws")
        val req = Request.Builder()
            .url(wsUrl)
            .addHeader("ngrok-skip-browser-warning", "1")
            .build()

        ws = client?.newWebSocket(req, object : WebSocketListener() {
            // Every callback checks it still belongs to the current socket: a
            // replaced socket's late onFailure would otherwise "lose" the new,
            // healthy connection and start a reconnect loop.
            override fun onOpen(webSocket: WebSocket, response: Response) {
                handler.post {
                    if (webSocket !== ws) return@post
                    reconnectDelay = 1
                    resetFrameFlow()
                    val auth = JSONObject().apply {
                        put("type", "auth")
                        put("token", token)
                    }
                    webSocket.send(auth.toString())
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                // Frame acks arrive ~15×/s; handle them right here on the
                // socket thread instead of queueing behind main-thread work.
                if (text == FRAME_ACK) {
                    if (webSocket === ws) onFrameAck()
                    return
                }
                handler.post {
                    if (webSocket !== ws) return@post
                    try {
                        val json = JSONObject(text)
                        val type = json.optString("type")
                        if (type == "e2e_hs") {
                            E2e.onHandshake(json, deviceId) { wire(it) }
                            return@post
                        }
                        if (type == "e2e") {
                            handleSealed(json)
                            return@post
                        }
                        val sealedOffer = type == "rtc_offer" && openOffer(json)
                        if (!E2e.acceptsPlain(type, sealedOffer)) return@post
                        when (type) {
                            "auth_ok" -> {
                                isAlive = true
                                updateNotification("Connected", serverUrl)
                                val reg = JSONObject().apply {
                                    put("type", "register")
                                    put("role", "phone")
                                    // Marks this as THE authoritative connection — the
                                    // background service owns control/file/camera handling,
                                    // and the server routes all device traffic to it (the
                                    // Flutter app's own socket is presence/UI only).
                                    put("agent", "service")
                                    put("deviceId", deviceId)
                                    put("deviceName", model)
                                    put("screenW", screenW)
                                    put("screenH", screenH)
                                    put("model", model)
                                    // Tells the server this build confirms control
                                    // commands and can report device status. Older
                                    // builds omit it and keep the fire-and-forget path.
                                    put("caps", org.json.JSONArray(CAPS))
                                    put("privateMode", E2e.isPrivate)
                                    put("locationSealed", E2e.isPaired)
                                }
                                webSocket.send(reg.toString())
                                // Capture survives a socket blip. Tell the server so a
                                // waiting browser re-attaches instead of re-requesting
                                // (which would mean a new permission dialog on 14+).
                                if (ScreenCaptureService.instance?.isStreaming == true) {
                                    webSocket.send("""{"type":"stream_started"}""")
                                }
                                if (CameraForegroundService.instance?.isStreaming == true) {
                                    webSocket.send(JSONObject().apply {
                                        put("type", "camera_streaming")
                                        put("front", _cameraFront)
                                    }.toString())
                                }
                                startLocationUpdates()
                            }
                            "auth_error" -> {
                                handleAuthFailure("Login expired — open the app to sign in")
                                return@post
                            }
                            "device_removed" -> {
                                handleAuthFailure(
                                    json.optString("reason").ifBlank { "Device removed from dashboard" }
                                )
                                return@post
                            }
                            "control" -> {
                                // Handle directly in Kotlin — works even when Flutter is dead
                                handleControl(json)
                                return@post
                            }
                            "pf_list", "pf_media", "pf_download", "pf_delete",
                            "pf_upload_start", "pf_upload_chunk", "pf_upload_cancel" -> {
                                handlePhoneFiles(json)
                                return@post
                            }
                            "pf_chunk_ack" -> {
                                val ackId = json.optString("id")
                                plainAcked[ackId]?.let { plainAcked[ackId] = maxOf(it, json.optInt("index")) }
                                return@post
                            }
                            "pf_download_cancel" -> {
                                cancelledDownloads.add(json.optString("id"))
                                return@post
                            }
                            "camera_start", "camera_stop", "camera_flip" -> {
                                handleCamera(json)
                                return@post
                            }
                            "stream_start", "stream_stop" -> {
                                handleScreenCapture(json)
                                return@post
                            }
                            "rtc_offer", "rtc_ice", "rtc_close" -> {
                                // Offers say which source they want; ICE/close for a
                                // tab the streamer doesn't know are ignored by it.
                                when (json.optString("kind")) {
                                    "camera" -> cameraRtc().onMessage(json)
                                    "screen" -> screenRtc().onMessage(json)
                                    else -> if (json.optString("type") == "rtc_offer") {
                                        screenRtc().onMessage(json)
                                    } else {
                                        rtcScreen?.onMessage(json); rtcCamera?.onMessage(json)
                                    }
                                }
                                return@post
                            }
                            "screen_mode" -> {
                                rtcModeWanted = json.optString("mode") == "rtc"
                                applyScreenRoute()
                                return@post
                            }
                            "camera_mode" -> {
                                camRtcModeWanted = json.optString("mode") == "rtc"
                                applyCameraRoute()
                                return@post
                            }
                            "screenshot" -> {
                                handleScreenshot()
                                return@post
                            }
                            "ring" -> {
                                handleRing()
                                return@post
                            }
                            "flash" -> {
                                handleFlash(json.optInt("count", 3))
                                return@post
                            }
                            else -> if (handleCommand(json)) return@post
                        }
                        onMessage?.invoke(text)
                    } catch (_: Exception) {}
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                handler.post { if (webSocket === ws) onLost() }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                // Complete the close handshake so onClosed actually fires.
                webSocket.close(code, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (code == 4001) {
                    if (authFailed) return
                    handler.post { handleAuthFailure(reason.ifEmpty { "Device removed" }) }
                    return
                }
                if (code != 1000) handler.post { if (webSocket === ws) onLost() }
            }
        })
    }

    private fun handleAuthFailure(message: String) {
        authFailed = true
        isAlive = false
        cancelReconnect()
        stopLocationUpdates()
        prefs.edit().remove("url").remove("token").remove("deviceId").apply()
        updateNotification(message, serverUrl)
        onMessage?.invoke("""{"type":"_auth_error"}""")
        try {
            stopService(Intent(this, CameraForegroundService::class.java))
        } catch (_: Exception) {}
        stopSelf()
    }

    private fun onLost() {
        val was = isAlive
        isAlive = false
        if (authFailed) return  // token rejected — don't reconnect until re-login
        if (was) {
            updateNotification("Reconnecting...", serverUrl)
            onMessage?.invoke("""{"type":"_disconnected"}""")
        }
        scheduleReconnect()
    }

    private fun scheduleReconnect() {
        // onFailure and onClosed can both report the same drop; never stack two timers.
        cancelReconnect()
        reconnectRunnable = Runnable {
            reconnectDelay = (reconnectDelay * 2).coerceAtMost(3)
            doConnect()
        }
        handler.postDelayed(reconnectRunnable!!, reconnectDelay * 1000)
    }

    private fun cancelReconnect() {
        reconnectRunnable?.let { handler.removeCallbacks(it) }
        reconnectRunnable = null
    }

    /** To the server in the clear. In Private mode only what E2e lets through. */
    fun send(json: String) {
        if (askedSealed.isNotEmpty()) {
            val s = try { askedSealed[JSONObject(json).optString("id")] } catch (_: Exception) { null }
            if (s != null) return sealTo(s, json)
        }
        if (E2e.maySendPlain(json)) wire(json)
    }

    private fun sendBinary(bytes: ByteString) {
        if (!E2e.isPrivate) ws?.send(bytes)
    }

    private fun wire(text: String) {
        ws?.send(text)
    }

    // ── End-to-end encryption (E2e.kt, docs/E2EE.md) ─────────────────────────

    /** Encrypted, to one browser tab. `bytes` is file or picture data beside the JSON. */
    private fun sealTo(s: E2e.Session, json: String, bytes: ByteArray = ByteArray(0), len: Int = bytes.size) {
        if (E2e.session(s.sid) !== s) return // ended, or its browser was removed
        try {
            E2e.seal(s, json, bytes, len) { n, box ->
                wire(JSONObject().put("type", "e2e").put("to", s.tab).put("sid", s.sid).put("n", n).put("box", box).toString())
            }
        } catch (e: Exception) {
            android.util.Log.e("PhoneRemote", "e2e seal: $e")
        }
    }

    /** A message only a paired browser can have written. */
    private fun handleSealed(json: JSONObject) {
        val s = E2e.session(json.optString("sid"))
        if (s == null) {
            // We restarted since: the browser must shake hands again.
            wire(JSONObject().put("type", "e2e_hs").put("step", "error").put("reason", "no_session")
                .put("sid", json.optString("sid")).put("to", json.optString("from")).toString())
            return
        }
        val opened = E2e.open(s, json.optLong("n"), json.optString("box"))
        val msg = JSONObject(opened.json)
        val fileKey = s.sid + "/" + msg.optString("id")
        val id = msg.optString("id")
        val type = msg.optString("type")
        // File requests answer on their own line already.
        if (id.isNotEmpty() && !type.startsWith("pf_")) askedSealed[id] = s
        when (type) {
            "control" -> if (!E2e.pairingActive()) handleControl(msg)
            "pf_list", "pf_media", "pf_download", "pf_delete",
            "pf_upload_start", "pf_upload_chunk", "pf_upload_cancel" -> handlePhoneFiles(msg, s, opened.bytes)
            "pf_download_cancel" -> if (s.acked.containsKey(msg.optString("id"))) cancelledDownloads.add(fileKey)
            "pf_chunk_ack" -> synchronized(s.acked) {
                val id = msg.optString("id")
                s.acked[id]?.let { s.acked[id] = maxOf(it, msg.optInt("index")) }
            }
            "screenshot" -> handleScreenshot(s)
            // Outside Private mode the server's plain start already did this.
            "watch" -> if (E2e.isPrivate) handleWatch(msg)
            "ring" -> handleRing()
            "flash" -> handleFlash(msg.optInt("count", 3))
            "hi" -> {
                sealTo(s, JSONObject().put("type", "caps").put("caps", org.json.JSONArray(CAPS))
                    .put("private", E2e.isPrivate).toString())
                sendLastLocation()
            }
            "get_location" -> sendLastLocation()
            // The browser removed the pairing. Sealed, so only it can say so.
            "unpair" -> {
                E2e.remove(s.bid)
                onBrowserRemoved()
            }
            // While a pairing code is on screen nobody operates the phone remotely.
            else -> if (!E2e.pairingActive()) handleCommand(msg)
        }
    }

    /** A paired browser wants to see the screen or the camera. */
    private fun handleWatch(msg: JSONObject) {
        if (msg.optString("kind") != "camera") {
            handleScreenCapture(JSONObject().put("type", "stream_start"))
            return
        }
        val front = msg.optBoolean("front", true)
        if (CameraForegroundService.instance?.isStreaming == true && front == _cameraFront) {
            // Another tab joined: restarting would interrupt the others.
            send(JSONObject().put("type", "camera_streaming").put("front", front).toString())
        } else {
            handleCamera(JSONObject().put("type", "camera_start").put("front", front))
        }
    }

    // Tabs whose video offer came encrypted ("kind:tab"): their answer goes back the same way.
    private val rtcSessions = java.util.concurrent.ConcurrentHashMap<String, E2e.Session>()

    /**
     * Decrypts a sealed WebRTC offer in place. The SDP holds the fingerprint of
     * the video's own encryption key, so a server that cannot change it cannot
     * slip into the call.
     */
    private fun openOffer(json: JSONObject): Boolean {
        val sdp = json.optString("sdp")
        val kind = if (json.optString("kind") == "camera") "camera" else "screen"
        val tab = kind + ":" + json.optString("from")
        rtcSessions.remove(tab)
        if (!sdp.startsWith(E2e.SEALED_SDP)) return false
        val parts = sdp.split(":") // e2e1:sid:n:box
        val s = E2e.session(parts[1]) ?: return false
        val offer = JSONObject(E2e.open(s, parts[2].toLong(), parts[3]).json)
        if (offer.optString("type") != "rtc_offer" || offer.optString("kind") != kind) return false
        json.put("sdp", offer.getString("sdp"))
        rtcSessions[tab] = s
        return true
    }

    private fun sendRtc(text: String) {
        val o = JSONObject(text)
        val kind = o.optString("kind")
        val s = rtcSessions[kind + ":" + o.optString("to")]
        if (o.optString("type") != "rtc_answer" || s == null) return send(text)
        if (E2e.session(s.sid) !== s) return // ended, or its browser was removed
        val answer = JSONObject().put("type", "rtc_answer").put("kind", kind).put("sdp", o.getString("sdp"))
        try {
            E2e.seal(s, answer.toString()) { n, box -> wire(o.put("sdp", "${E2e.SEALED_SDP}${s.sid}:$n:$box").toString()) }
        } catch (e: Exception) {
            android.util.Log.e("PhoneRemote", "e2e answer: $e")
        }
    }

    /** The user flipped Private mode in the app. */
    fun onPrivateModeChanged() = handler.post {
        if (E2e.isPrivate) {
            // Calls set up before this may not be encrypted end to end.
            rtcSessions.clear()
            stopAllVideo()
        }
        tellServer()
    }

    /** The user paired a browser in the app. */
    fun onBrowserPaired() = handler.post { tellServer() }

    /** The user removed a browser: whatever it is watching ends now. */
    fun onBrowserRemoved() = handler.post {
        stopAllVideo()
        tellServer()
    }

    private fun stopAllVideo() {
        if (ScreenCaptureService.instance?.isStreaming == true) stopScreenStreaming() else stopScreenRtc()
        if (CameraForegroundService.instance?.isStreaming == true) stopCamera() else stopCameraRtc()
    }

    private fun tellServer() {
        send(JSONObject().put("type", "private_mode").put("on", E2e.isPrivate).put("locationSealed", E2e.isPaired).toString())
        // Paired browsers believe only this sealed copy: the server could fake the plain one.
        val sealed = JSONObject().put("type", "private_mode").put("on", E2e.isPrivate).toString()
        E2e.confirmedSessions().forEach { sealTo(it, sealed) }
        sendLastLocation()
    }

    // ── Live-frame flow control ──────────────────────────────────────────────
    // The server acks every screen frame. At most FRAME_WINDOW may be
    // unacknowledged; beyond that the capture loop doesn't even encode, so a
    // network spike costs dropped frames, never a backlog of stale ones.
    // Gating only starts after the first ack, so an older server still works.
    private val framesInFlight = java.util.ArrayDeque<Long>() // send times, oldest first
    @Volatile private var serverAcksFrames = false
    @Volatile private var frameQuality = DEFAULT_FRAME_QUALITY

    private fun resetFrameFlow() {
        synchronized(framesInFlight) {
            framesInFlight.clear()
            serverAcksFrames = false
        }
    }

    private fun screenFrameAllowed(): Boolean {
        val queued = ws?.queueSize() ?: return false
        if (queued > 0L) return false
        if (!serverAcksFrames) return true
        synchronized(framesInFlight) {
            if (framesInFlight.size < FRAME_WINDOW) return true
            // Acks stopped entirely (lost with a dying socket): start over
            // rather than freezing the stream.
            if (System.currentTimeMillis() - framesInFlight.peekLast() > FRAME_ACK_STALL_MS) {
                framesInFlight.clear()
                return true
            }
            return false
        }
    }

    private fun onFrameAck() {
        val rtt: Long
        synchronized(framesInFlight) {
            serverAcksFrames = true
            val sentAt = framesInFlight.pollFirst() ?: return
            rtt = System.currentTimeMillis() - sentAt
        }
        // Trade sharpness for speed when frames take long to get through
        // (slow uplink), and win it back when the link is quick.
        frameQuality = when {
            rtt > 400 -> (frameQuality - 5).coerceAtLeast(MIN_FRAME_QUALITY)
            rtt < 150 -> (frameQuality + 1).coerceAtMost(MAX_FRAME_QUALITY)
            else -> frameQuality
        }
        ScreenCaptureService.instance?.jpegQuality = frameQuality
    }

    private fun sendScreenFrame(jpegBytes: ByteArray) {
        // JPEG fallback switched off: screen goes over WebRTC only. (The capture
        // loop keeps running — it also tracks rotation for the WebRTC surface.)
        if (!JPEG_FALLBACK) return
        if (!screenFrameAllowed()) return
        val payload = ByteArray(jpegBytes.size + 1)
        payload[0] = 0x01
        jpegBytes.copyInto(payload, destinationOffset = 1)
        synchronized(framesInFlight) { framesInFlight.addLast(System.currentTimeMillis()) }
        sendBinary(ByteString.of(*payload))
    }

    // Called by MainActivity after the user grants screen recording permission,
    // and by handleScreenCapture when a projection token already exists.
    fun startScreenStreaming() {
        val svc = ScreenCaptureService.instance
        svc?.frameGate = ::screenFrameAllowed
        svc?.jpegQuality = frameQuality
        if (svc == null || !svc.startStreaming { jpegBytes -> sendScreenFrame(jpegBytes) }) {
            // No token, or it's spent (Android 14+ allows one capture session
            // per consent): ask the user again.
            requestProjection()
            return
        }
        send("""{"type":"stream_started"}""")
        onMessage?.invoke("""{"type":"_screen_started"}""")
        clearProjectionPrompt()
    }

    // ── WebRTC screen path ───────────────────────────────────────────────────
    // WebRTC first: the server sends screen_mode=rtc as soon as every watching
    // tab has offered a peer, and we feed WebRTC from the first frame. A failed
    // or closed peer (or a JPEG-only tab joining) moves the mirror back to JPEG.
    // Re-routing on every peer change also re-attaches the display, which makes
    // the compositor emit a fresh frame for a peer that just connected to a
    // still screen.
    private var rtcScreen: WebRtcStreamer? = null
    @Volatile private var rtcModeWanted = false

    private fun screenRtc(): WebRtcStreamer =
        rtcScreen ?: WebRtcStreamer(this, WebRtcStreamer.Kind.SCREEN, ::sendRtc) { handler.post { applyScreenRoute() } }
            .also { rtcScreen = it }

    private fun applyScreenRoute() {
        val rtc = rtcScreen
        val useRtc = rtcModeWanted && rtc != null && rtc.peerCount > 0
        ScreenCaptureService.instance?.routeTo(if (useRtc) rtc else null)
    }

    private fun stopScreenRtc() {
        rtcModeWanted = false
        rtcScreen?.closeAll()
    }

    // ── WebRTC camera path ───────────────────────────────────────────────────
    // Same rule as the screen: WebRTC first (camera_mode=rtc once every camera
    // tab has offered a peer), JPEG when a peer fails. The camera stays open in CameraForegroundService (the
    // camera-type foreground service Android requires for background capture);
    // only its output surface moves between the JPEG reader and WebRTC.
    private var rtcCamera: WebRtcStreamer? = null
    @Volatile private var camRtcModeWanted = false

    private fun cameraRtc(): WebRtcStreamer =
        rtcCamera ?: WebRtcStreamer(this, WebRtcStreamer.Kind.CAMERA, ::sendRtc) { handler.post { applyCameraRoute() } }
            .also { rtcCamera = it }

    private fun applyCameraRoute() {
        val rtc = rtcCamera
        val useRtc = camRtcModeWanted && rtc != null && rtc.peerCount > 0
        CameraForegroundService.instance?.routeTo(if (useRtc) rtc else null)
    }

    private fun stopCameraRtc() {
        camRtcModeWanted = false
        CameraForegroundService.instance?.routeTo(null)
        rtcCamera?.closeAll()
    }

    fun stopScreenStreaming() {
        streamRequested = false
        stopScreenRtc()
        ScreenCaptureService.instance?.stop()
        send("""{"type":"stream_stopped"}""")
        onMessage?.invoke("""{"type":"_screen_stopped"}""")
        clearProjectionPrompt()
    }

    /** The user dismissed the screen-recording dialog. */
    fun onProjectionDenied() {
        if (!streamRequested) return
        streamRequested = false
        send("""{"type":"stream_error","reason":"permission_denied"}""")
        clearProjectionPrompt()
    }

    /** Sharing ended outside our control (status-bar "Stop sharing", token revoked). */
    fun onProjectionStopped() {
        handler.post {
            streamRequested = false
            stopScreenRtc()
            send("""{"type":"stream_error","reason":"projection_stopped"}""")
            onMessage?.invoke("""{"type":"_screen_stopped"}""")
        }
    }

    private fun requestProjection() {
        // Shown from anywhere, and also try to bring the app to the front directly.
        showProjectionPromptNotification()
        try {
            val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
                action = ACTION_REQUEST_PROJECTION
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            }
            if (launch != null) startActivity(launch)
        } catch (_: Exception) {}
    }

    private fun clearProjectionPrompt() {
        updateNotification(if (isAlive) "Connected" else "Reconnecting...", serverUrl)
        (getSystemService(NOTIFICATION_SERVICE) as NotificationManager).cancel(NOTIF_ID_PROMPT)
    }

    private fun startLocationUpdates() {
        if (checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION)
                != android.content.pm.PackageManager.PERMISSION_GRANTED) return
        locationManager = getSystemService(LOCATION_SERVICE) as LocationManager
        val lm = locationManager ?: return
        sendLastLocation()
        val providers = listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
        // Request live updates: every 15s or 10m movement
        for (provider in providers) {
            try { lm.requestLocationUpdates(provider, 15_000L, 10f, locationListener) } catch (_: Exception) {}
        }
    }

    private fun sendLastLocation() {
        val lm = locationManager ?: return
        try {
            listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
                .mapNotNull { lm.getLastKnownLocation(it) }
                .maxByOrNull { it.time }
                ?.let { locationListener.onLocationChanged(it) }
        } catch (_: SecurityException) {}
    }

    private fun stopLocationUpdates() {
        try { locationManager?.removeUpdates(locationListener) } catch (_: Exception) {}
        locationManager = null
    }

    /**
     * Reads notifications — active ones plus a short history, since the useful
     * ones (an OTP) are often gone by the time an agent asks.
     */
    private fun handleNotifications(json: JSONObject) {
        val id = json.optString("id")
        if (id.isEmpty()) return
        val out = JSONObject().apply { put("type", "notifications_result"); put("id", id) }
        try {
            if (!NotificationService.isGranted(this)) {
                out.put("error", "notification_access_not_granted")
            } else {
                val svc = NotificationService.instance
                // Granted but unbound happens briefly after the grant, or if the
                // system hasn't rebound us yet — history still has what we saw.
                out.put("active", svc?.active() ?: org.json.JSONArray())
                out.put("recent", NotificationService.snapshot())
                if (svc == null) out.put("note", "listener_not_bound")
            }
        } catch (e: Exception) {
            out.put("error", e.message ?: "notifications_failed")
        }
        send(out.toString())
    }

    /**
     * Reads the screen as structured data instead of pixels. Runs on the main
     * thread: AccessibilityNodeInfo must be touched from the thread that owns
     * the service, and onMessage already posts here.
     */
    private fun handleUiTree(json: JSONObject) {
        val id = json.optString("id")
        if (id.isEmpty()) return
        val out = JSONObject().apply {
            put("type", "ui_tree_result")
            put("id", id)
        }
        val svc = RemoteAccessibilityService.instance
        if (svc == null) {
            out.put("error", "accessibility_not_enabled")
            send(out.toString())
            return
        }
        refreshScreenSize()
        try {
            val (nodes, truncated) = svc.uiTree(
                json.optBoolean("all", false),
                if (json.has("filter")) json.optString("filter") else null,
                screenW.toFloat(), screenH.toFloat(),
            )
            out.put("package", svc.foregroundPackage() ?: JSONObject.NULL)
            out.put("nodes", nodes)
            if (truncated) out.put("truncated", true)
        } catch (e: Exception) {
            out.put("error", e.message ?: "ui_tree_failed")
        }
        send(out.toString())
    }

    /**
     * Snapshot of what an agent needs to know before it acts: whether touch
     * injection will work at all, whether anyone can see the screen, and how
     * much battery/connectivity is left to work with. Answers "why did my tap
     * do nothing" up front instead of after a failed screenshot round-trip.
     */
    private fun handleDeviceStatus(json: JSONObject) {
        val id = json.optString("id")
        if (id.isEmpty()) return
        val o = JSONObject().apply {
            put("type", "device_status_result")
            put("id", id)
        }
        // Each field is read independently: a single unavailable one (a missing
        // permission, an OEM quirk) must not take the whole report down with it.
        // The accessibility flag in particular is the one an agent most needs
        // when things are already going wrong.
        fun <T> field(name: String, read: () -> T) {
            try { o.put(name, read() ?: JSONObject.NULL) } catch (_: Exception) { o.put(name, JSONObject.NULL) }
        }

        field("battery") {
            (getSystemService(BATTERY_SERVICE) as android.os.BatteryManager)
                .getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY)
        }
        field("charging") { (getSystemService(BATTERY_SERVICE) as android.os.BatteryManager).isCharging }
        field("screenOn") { (getSystemService(POWER_SERVICE) as android.os.PowerManager).isInteractive }
        // Lock screen showing (PIN/pattern/swipe). Taps can't reach apps until unlocked.
        field("locked") { (getSystemService(KEYGUARD_SERVICE) as KeyguardManager).isKeyguardLocked }
        // The single most useful field: touch/type silently no-op without this.
        field("accessibilityEnabled") { RemoteAccessibilityService.instance != null }
        field("notificationAccess") { NotificationService.isGranted(this) }
        field("foregroundApp") { RemoteAccessibilityService.instance?.foregroundPackage() }
        field("network") {
            val cm = getSystemService(CONNECTIVITY_SERVICE) as android.net.ConnectivityManager
            val nc = cm.getNetworkCapabilities(cm.activeNetwork)
            when {
                nc == null -> "none"
                nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                else -> "other"
            }
        }
        field("screenW") { screenW }
        field("screenH") { screenH }
        field("model") { model }
        field("androidSdk") { android.os.Build.VERSION.SDK_INT }
        // UI language (e.g. "en-IN", "hi-IN"). Agents match on-screen labels
        // like "Send" or "Set as wallpaper"; in another language those miss.
        field("language") {
            val locales = resources.configuration.locales
            if (locales.isEmpty) java.util.Locale.getDefault().toLanguageTag() else locales[0].toLanguageTag()
        }
        // Doze exemption: when false, the OS may throttle this service's
        // socket in the background — the usual cause of a silent offline.
        field("batteryOptimized") {
            !(getSystemService(POWER_SERVICE) as android.os.PowerManager).isIgnoringBatteryOptimizations(packageName)
        }
        send(o.toString())
    }

    /**
     * Reports the outcome of a control command back to the server, which is
     * waiting on this exact id. Silent on commands sent without an id (the
     * browser dashboard doesn't correlate) so old senders are unaffected.
     */
    private fun controlAck(id: String, action: String, ok: Boolean, error: String? = null) {
        if (id.isEmpty()) return
        val o = JSONObject().apply {
            put("type", "control_ack")
            put("id", id)
            put("action", action)
            put("ok", ok)
            if (!ok && error != null) put("error", error)
        }
        send(o.toString())
    }

    // Normalised coordinates map onto the screen as it is NOW: the size cached
    // at connect time is wrong (axes swapped) once the phone rotates.
    private fun refreshScreenSize() {
        try {
            val p = ScreenCaptureService.realScreenSize(this)
            if (p.x > 0 && p.y > 0) { screenW = p.x; screenH = p.y }
        } catch (_: Exception) {}
    }

    private val OWN_SCREEN_ACTIONS = setOf("tap", "swipe", "long_press", "pinch", "scroll", "text", "paste")

    private fun handleControl(json: JSONObject) {
        val id = json.optString("id")
        val action = json.optString("action")
        // Every early return below used to be a silent no-op: the command
        // vanished and the caller was still told it succeeded. Each one now
        // reports why nothing happened.
        val svc = RemoteAccessibilityService.instance
        if (svc == null) {
            controlAck(id, action, false, "accessibility_not_enabled")
            return
        }
        refreshScreenSize()
        val w = screenW.toFloat()
        val h = screenH.toFloat()
        if (w <= 0f || h <= 0f) {
            controlAck(id, action, false, "screen_size_unknown")
            return
        }
        val gestureAck = { ok: Boolean ->
            controlAck(id, action, ok, "gesture_rejected_by_system")
        }
        // Phone Remote's own screens (pairing, Private mode) are for the person
        // holding the phone. Whatever is controlling it from afar, a paired AI
        // helper included, may not tap, swipe or type there. Back, Home and
        // Recents still work, so it can always leave.
        if (action in OWN_SCREEN_ACTIONS && svc.foregroundPackage() == packageName) {
            controlAck(id, action, false, "own_screen_hands_off")
            return
        }
        try {
            when (action) {
                "tap"      -> svc.tap(
                    (json.getDouble("x") * w).toFloat(),
                    (json.getDouble("y") * h).toFloat(),
                    gestureAck
                )
                "swipe"    -> svc.swipe(
                    (json.getDouble("x1") * w).toFloat(),
                    (json.getDouble("y1") * h).toFloat(),
                    (json.getDouble("x2") * w).toFloat(),
                    (json.getDouble("y2") * h).toFloat(),
                    json.optInt("ms", 300).toLong(),
                    gestureAck
                )
                // A zero-distance stroke held in place is how Android sees a long press.
                "long_press" -> {
                    val x = (json.getDouble("x") * w).toFloat()
                    val y = (json.getDouble("y") * h).toFloat()
                    svc.swipe(x, y, x, y, json.optInt("ms", 800).coerceIn(500, 3000).toLong(), gestureAck)
                }
                "pinch"    -> svc.pinch(
                    (json.getDouble("x") * w).toFloat(),
                    (json.getDouble("y") * h).toFloat(),
                    w, h,
                    json.getDouble("from").toFloat(),
                    json.getDouble("to").toFloat(),
                    json.optInt("ms", 350).coerceIn(100, 2000).toLong(),
                    gestureAck
                )
                "scroll"   -> svc.scroll(
                    (json.getDouble("x") * w).toFloat(),
                    (json.getDouble("y") * h).toFloat(),
                    (json.getDouble("dy") * h).toFloat(),
                    gestureAck
                )
                "keyevent" -> controlAck(id, action,
                    svc.pressKey(json.optString("keycode", "KEYCODE_BACK")), "key_not_accepted")
                "text"     -> controlAck(id, action,
                    svc.typeText(json.optString("value", ""), json.optBoolean("replace", false)), "no_focused_text_field")
                "paste"    -> controlAck(id, action,
                    svc.pasteText(json.optString("value", ""), json.optBoolean("replace", false)), "paste_rejected")
                "back"     -> controlAck(id, action, svc.pressKey("KEYCODE_BACK"), "key_not_accepted")
                "home"     -> controlAck(id, action, svc.pressKey("KEYCODE_HOME"), "key_not_accepted")
                "recents"  -> controlAck(id, action, svc.pressKey("KEYCODE_APP_SWITCH"), "key_not_accepted")
                else       -> controlAck(id, action, false, "unknown_action")
            }
        } catch (e: Exception) {
            controlAck(id, action, false, e.message ?: "exception")
        }
    }

    // Android shared-storage root. All phone-file operations are confined here —
    // an authoritative OS-level guard, independent of the browser's own check.
    private val phoneBase = "/storage/emulated/0"

    /** Resolves a path (handling ../symlinks) and returns the File only if it
     *  lands inside phoneBase; otherwise null. Empty path → the base itself. */
    private fun confinedFile(path: String): java.io.File? = try {
        val base = java.io.File(phoneBase).canonicalFile
        val f = java.io.File(path.ifEmpty { phoneBase }).canonicalFile
        if (f.path == base.path || f.path.startsWith(base.path + java.io.File.separator)) f else null
    } catch (_: Exception) { null }

    private fun pfErr(id: String, msg: String) =
        JSONObject().apply { put("type", "pf_error"); put("id", id); put("error", msg) }.toString()

    private fun discardUpload(id: String) {
        val sess = synchronized(uploadSessions) {
            uploadTouchedAt.remove(id)
            uploadSessions.remove(id)
        } ?: return
        try { sess.stream.close() } catch (_: Exception) {}
        try { sess.tmp.delete() } catch (_: Exception) {}
    }

    // Abandoned-upload cleanup. If the sender dies mid-upload the open .part
    // file would sit on disk forever: a pf_upload_cancel frees it instantly,
    // and this idle-TTL sweep is the safety net for the case where the cancel
    // itself is lost in the disconnect.
    private val uploadIdleTtlMs = 60_000L
    private val uploadSweeper = object : Runnable {
        override fun run() {
            val cutoff = System.currentTimeMillis() - uploadIdleTtlMs
            val stale = synchronized(uploadSessions) { uploadTouchedAt.filterValues { it < cutoff }.keys.toList() }
            stale.forEach { discardUpload(it) }
            val more = synchronized(uploadSessions) { uploadTouchedAt.isNotEmpty() }
            if (more) handler.postDelayed(this, 30_000L)
        }
    }

    private fun touchUpload(id: String) {
        synchronized(uploadSessions) { uploadTouchedAt[id] = System.currentTimeMillis() }
        handler.removeCallbacks(uploadSweeper)
        handler.postDelayed(uploadSweeper, 30_000L)
    }

    // Ordering matters for uploads: pf_upload_start and the first
    // pf_upload_chunk used to run on independent threads, so a single-chunk
    // upload could be processed before its start registered the destination
    // path → "Invalid upload path". One worker keeps phone-file ops in strict
    // arrival order; downloads get their own thread so a long transfer can't
    // stall uploads/listing.
    private val pfExecutor = java.util.concurrent.Executors.newSingleThreadExecutor()

    // Whole seconds, rounded down like WhatsApp shows it (28.27 s -> 0:28).
    // 0 when the file can't be read as media.
    private fun mediaSeconds(f: java.io.File): Int {
        val r = android.media.MediaMetadataRetriever()
        return try {
            r.setDataSource(f.path)
            val ms = r.extractMetadata(android.media.MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
            (ms / 1000).toInt()
        } catch (_: Exception) {
            0
        } finally {
            try { r.release() } catch (_: Exception) {}
        }
    }

    /** `s` is the encrypted session the request came in on (null: in the clear); `bytes` its file data. */
    private fun handlePhoneFiles(json: JSONObject, s: E2e.Session? = null, bytes: ByteArray? = null) {
        val id = json.optString("id")
        // A server guessing ids must not reach into an encrypted transfer.
        val key = if (s == null) id else s.sid + "/" + id
        fun reply(text: String) = if (s == null) send(text) else sealTo(s, text)
        val work = Runnable {
            try {
                when (json.optString("type")) {
                    "pf_list" -> {
                        val dir = confinedFile(json.optString("path"))
                        if (dir == null) {
                            reply(pfErr(id, "Access denied: outside shared storage"))
                            return@Runnable
                        }
                        val path = dir.path
                        if (!dir.exists()) {
                            reply(JSONObject().apply { put("type", "pf_error"); put("id", id); put("error", "Directory not found: $path") }.toString())
                            return@Runnable
                        }
                        val entries = org.json.JSONArray()
                        dir.listFiles()
                            ?.sortedWith(compareBy({ it.isFile }, { it.name.lowercase() }))
                            ?.forEach { f ->
                                entries.put(JSONObject().apply {
                                    put("name", f.name)
                                    put("path", f.absolutePath)
                                    put("type", if (f.isDirectory) "dir" else "file")
                                    put("size", f.length())
                                    put("modified", f.lastModified())
                                })
                            }
                        reply(JSONObject().apply {
                            put("type", "pf_list_result"); put("id", id)
                            put("path", path); put("entries", entries)
                            // One number per reply so the server can show file times
                            // in the phone's own clock (what a chat displays).
                            put("tzOffsetMin", java.util.TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60000)
                        }.toString())
                    }
                    "pf_media" -> {
                        // Lengths in whole seconds (0 = unknown), same order as `paths`.
                        // Only the files list_files is about to show are asked for.
                        val paths = json.optJSONArray("paths")
                        val out = org.json.JSONArray()
                        val count = minOf(paths?.length() ?: 0, 40)
                        for (i in 0 until count) {
                            val f = confinedFile(paths!!.optString(i))
                            out.put(if (f != null && f.isFile) mediaSeconds(f) else 0)
                        }
                        reply(JSONObject().apply {
                            put("type", "pf_media_result"); put("id", id); put("d", out)
                        }.toString())
                    }
                    "pf_download" -> {
                        val file = confinedFile(json.optString("path"))
                        if (file == null) {
                            reply(pfErr(id, "Access denied: outside shared storage"))
                            return@Runnable
                        }
                        if (!file.exists()) {
                            reply(JSONObject().apply { put("type", "pf_error"); put("id", id); put("error", "File not found") }.toString())
                            return@Runnable
                        }
                        // Stream from disk in 64KB reads — file.readBytes() held the
                        // whole file in memory, which hurt on 20MB+ downloads.
                        val chunkSize = 65536
                        val fileLen = file.length()
                        if (fileLen == 0L) {
                            reply(JSONObject().apply {
                                put("type", "pf_chunk"); put("id", id)
                                put("index", 0); put("total", 1); put("done", true); put("data", "")
                            }.toString())
                            return@Runnable
                        }
                        val total = ((fileLen + chunkSize - 1) / chunkSize).toInt()
                        // After a dropped connection the other side asks for the rest only.
                        val from = json.optInt("from").coerceIn(0, total - 1)
                        var index = from
                        var sent = from.toLong() * chunkSize
                        // Send only as far ahead as gets through in a couple of seconds.
                        // The connection's "are you there?" queues behind the file, and on a
                        // slow upload a fixed 16 pieces held it past the 10s limit, which
                        // dropped the connection over and over.
                        val acks: MutableMap<String, Int> = s?.acked ?: plainAcked
                        acks[id] = from - 1
                        val sentAt = LongArray(total)
                        var window = 2
                        var seen = from - 1
                        java.io.FileInputStream(file).use { fis ->
                            fis.channel.position(sent)
                            val buf = ByteArray(chunkSize)
                            while (sent < fileLen) {
                                if (cancelledDownloads.remove(key)) return@Runnable
                                // Backpressure: OkHttp's send() only queues — pushing all
                                // chunks at once balloons the write queue and stalls/kills
                                // the socket on big files. Let the queue drain first.
                                // Encrypted downloads also wait for the browser itself, or
                                // a slow one would pile the file up on the server.
                                var waitedMs = 0L
                                while (true) {
                                    val acked = minOf(acks[id] ?: -1, index - 1)
                                    if (acked > seen) {
                                        val took = android.os.SystemClock.elapsedRealtime() - sentAt[acked]
                                        window = if (took < 2000) minOf(window + (acked - seen), 16) else maxOf(window / 2, 1)
                                        seen = acked
                                    }
                                    if ((ws?.queueSize() ?: 0L) <= 256 * 1024 && index - acked <= window) break
                                    if (cancelledDownloads.remove(key)) return@Runnable
                                    Thread.sleep(20)
                                    waitedMs += 20
                                    if (waitedMs > 30000) {
                                        reply(pfErr(id, "Download aborted: connection stalled"))
                                        return@Runnable
                                    }
                                }
                                var n = 0
                                while (n < chunkSize) {
                                    val r = fis.read(buf, n, chunkSize - n)
                                    if (r < 0) break
                                    n += r
                                }
                                if (n <= 0) break
                                sent += n
                                val chunk = JSONObject().apply {
                                    put("type", "pf_chunk"); put("id", id)
                                    put("index", index); put("total", total)
                                    put("done", sent >= fileLen)
                                }
                                sentAt[index] = android.os.SystemClock.elapsedRealtime()
                                if (s != null) sealTo(s, chunk.toString(), buf, n)
                                else reply(chunk.put("data", android.util.Base64.encodeToString(if (n == chunkSize) buf else buf.copyOf(n), android.util.Base64.NO_WRAP)).toString())
                                index++
                            }
                        }
                    }
                    "pf_upload_start" -> {
                        val dest = confinedFile(json.optString("path"))
                        if (dest == null) {
                            reply(pfErr(id, "Access denied: outside shared storage"))
                            return@Runnable
                        }
                        dest.parentFile?.mkdirs()
                        val tmp = java.io.File(dest.path + ".part")
                        // Replace any stale session for this id, or for this file: a retry
                        // after a dropped connection reuses the .part, and the old
                        // session's cleanup would later delete it from under the new one.
                        synchronized(uploadSessions) {
                            uploadSessions.filterValues { it.tmp.path == tmp.path }.keys.toList()
                        }.forEach { discardUpload(it) }
                        discardUpload(key)
                        val stream = java.io.BufferedOutputStream(java.io.FileOutputStream(tmp))
                        synchronized(uploadSessions) { uploadSessions[key] = UploadSession(tmp, dest.path, stream) }
                        touchUpload(key)
                    }
                    "pf_upload_cancel" -> {
                        // Sender aborted (timeout/disconnect) — close and delete the .part now.
                        discardUpload(key)
                    }
                    "pf_upload_chunk" -> {
                        val sess = synchronized(uploadSessions) { uploadSessions[key] }
                        if (sess == null) {
                            reply(JSONObject().apply { put("type", "pf_error"); put("id", id); put("error", "Invalid upload path") }.toString())
                            return@Runnable
                        }
                        val index = json.optInt("index")
                        if (index < sess.nextIndex) {
                            // Duplicate (the sender re-sent after a lost ack) — the bytes
                            // are already on disk, so just re-ack without writing.
                            reply(JSONObject().apply {
                                put("type", "pf_upload_chunk_ack"); put("id", id); put("index", index)
                            }.toString())
                            return@Runnable
                        }
                        if (index > sess.nextIndex) {
                            discardUpload(key)
                            reply(JSONObject().apply { put("type", "pf_error"); put("id", id); put("error", "Chunk ${index} arrived out of order (expected ${sess.nextIndex}) — restart the upload") }.toString())
                            return@Runnable
                        }
                        val data = bytes ?: android.util.Base64.decode(json.optString("data"), android.util.Base64.DEFAULT)
                        sess.stream.write(data)
                        sess.nextIndex++
                        touchUpload(key)
                        if (!json.optBoolean("done")) {
                            // Flow control: browser waits for this ack before sending the
                            // next chunk — prevents flooding the WebSocket on large files
                            // (same pattern as pf_chunk_ack on the download path).
                            reply(JSONObject().apply {
                                put("type", "pf_upload_chunk_ack")
                                put("id", id)
                                put("index", json.optInt("index"))
                            }.toString())
                        }
                        if (json.optBoolean("done")) {
                            synchronized(uploadSessions) { uploadSessions.remove(key); uploadTouchedAt.remove(key) }
                            sess.stream.close()
                            val final = java.io.File(sess.finalPath)
                            if (final.exists()) final.delete()
                            if (!sess.tmp.renameTo(final)) {
                                // Rename can fail across mounts — fall back to copy+delete.
                                sess.tmp.copyTo(final, overwrite = true)
                                sess.tmp.delete()
                            }
                            // Tell MediaStore about the new file so Photos/Gallery and
                            // pickers see it right away instead of whenever the system
                            // next rescans.
                            scanIntoMediaStore(final.path)
                            reply(JSONObject().apply { put("type", "pf_upload_ok"); put("id", id); put("path", sess.finalPath) }.toString())
                        }
                    }
                    "pf_delete" -> {
                        val f = confinedFile(json.optString("path"))
                        if (f == null || f.path == java.io.File(phoneBase).canonicalFile.path) {
                            // Never allow deleting outside the base, or the base root itself
                            reply(pfErr(id, "Access denied"))
                            return@Runnable
                        }
                        if (f.isDirectory) f.deleteRecursively() else f.delete()
                        reply(JSONObject().apply { put("type", "pf_delete_ok"); put("id", id); put("path", f.path) }.toString())
                    }
                }
            } catch (e: Exception) {
                try { reply(JSONObject().apply { put("type", "pf_error"); put("id", id); put("error", e.message ?: "Unknown error") }.toString()) } catch (_: Exception) {}
            } finally {
                if (json.optString("type") == "pf_download") {
                    s?.acked?.remove(id)
                    if (s == null) plainAcked.remove(id)
                    cancelledDownloads.remove(key)
                }
            }
        }
        // Downloads stream for a while — keep them off the ordered worker.
        if (json.optString("type") == "pf_download") Thread(work).start() else pfExecutor.execute(work)
    }

    /**
     * Looks a person up in the phone's contacts by name, so an agent can go
     * from "message Utkarsh" to a number without scrolling the Contacts app.
     * Read-only. Needs the READ_CONTACTS grant, which the user gives once on
     * the phone (App info → Permissions → Contacts); without it the reply
     * says so instead of failing silently.
     */
    private fun handleContacts(json: JSONObject) {
        val id = json.optString("id")
        if (id.isEmpty()) return
        Thread {
            val out = JSONObject().apply { put("type", "contacts_result"); put("id", id) }
            try {
                if (androidx.core.content.ContextCompat.checkSelfPermission(this, android.Manifest.permission.READ_CONTACTS)
                    != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    out.put("error", "contacts_permission_not_granted")
                } else {
                    val query = json.optString("query").trim()
                    val limit = json.optInt("limit", 10).coerceIn(1, 50)
                    val phone = android.provider.ContactsContract.CommonDataKinds.Phone.CONTENT_URI
                    val nameCol = android.provider.ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME
                    val numCol = android.provider.ContactsContract.CommonDataKinds.Phone.NUMBER
                    val idCol = android.provider.ContactsContract.CommonDataKinds.Phone.CONTACT_ID
                    val where = if (query.isEmpty()) null else "$nameCol LIKE ?"
                    val args = if (query.isEmpty()) null else arrayOf("%" + query + "%")
                    // One entry per contact, numbers de-duplicated by their digits.
                    val byContact = LinkedHashMap<Long, Pair<String, LinkedHashMap<String, String>>>()
                    contentResolver.query(phone, arrayOf(idCol, nameCol, numCol), where, args, "$nameCol COLLATE NOCASE ASC")?.use { c ->
                        while (c.moveToNext()) {
                            val num = c.getString(2) ?: continue
                            val entry = byContact.getOrPut(c.getLong(0)) { Pair(c.getString(1) ?: "", LinkedHashMap()) }
                            entry.second.putIfAbsent(num.filter { it.isDigit() }, num)
                        }
                    }
                    val arr = org.json.JSONArray()
                    byContact.values.take(limit).forEach { (name, nums) ->
                        arr.put(JSONObject().apply {
                            put("name", name)
                            put("numbers", org.json.JSONArray(nums.values.toList()))
                        })
                    }
                    out.put("contacts", arr)
                    out.put("total", byContact.size)
                }
            } catch (e: Exception) {
                out.put("error", e.message ?: "contacts_failed")
            }
            send(out.toString())
        }.start()
    }

    // Everything the launcher would show. Lets an agent discover what's
    // actually installed instead of guessing package names at open_app.
    private fun handleListApps(json: JSONObject) {
        val id = json.optString("id")
        if (id.isEmpty()) return
        Thread {
            val out = JSONObject().apply { put("type", "list_apps_result"); put("id", id) }
            try {
                val pm = packageManager
                val mainIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                val apps = pm.queryIntentActivities(mainIntent, 0)
                    .mapNotNull { ri ->
                        val lbl = ri.loadLabel(pm)?.toString() ?: return@mapNotNull null
                        Triple(lbl, ri.activityInfo.packageName, ri.activityInfo.applicationInfo.flags)
                    }
                    .distinctBy { it.second }
                    .sortedBy { it.first.lowercase() }
                // sizes:true → also report storage per app (app + data + cache).
                // Needs the "Usage access" special permission (Android 8+).
                val wantSizes = json.optBoolean("sizes", false)
                var stats: android.app.usage.StorageStatsManager? = null
                if (wantSizes) {
                    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                        out.put("sizes_error", "requires_android_8")
                    } else if (!UsageAccess.granted(this)) {
                        out.put("sizes_error", "usage_access_not_granted")
                    } else {
                        stats = getSystemService(Context.STORAGE_STATS_SERVICE) as android.app.usage.StorageStatsManager
                    }
                }
                val statsMgr = stats
                // usage:true → when each app was last used (and installed), for
                // find_unused_apps. Same "Usage access" grant as sizes.
                var lastUsed: Map<String, android.app.usage.UsageStats>? = null
                if (json.optBoolean("usage", false)) {
                    if (!UsageAccess.granted(this)) {
                        out.put("usage_error", "usage_access_not_granted")
                    } else {
                        val usm = getSystemService(Context.USAGE_STATS_SERVICE) as android.app.usage.UsageStatsManager
                        val now = System.currentTimeMillis()
                        lastUsed = usm.queryAndAggregateUsageStats(now - 365L * 24 * 3600 * 1000, now)
                    }
                }
                val usageMap = lastUsed
                val arr = org.json.JSONArray()
                apps.forEach { (lbl, pkg, flags) ->
                    arr.put(JSONObject().apply {
                        put("name", lbl); put("package", pkg)
                        // Came with the phone's firmware (realme/Google preinstalls
                        // included). updated = a preinstalled app since updated from
                        // the Play Store — still a system app.
                        put("system", flags and android.content.pm.ApplicationInfo.FLAG_SYSTEM != 0)
                        if (flags and android.content.pm.ApplicationInfo.FLAG_UPDATED_SYSTEM_APP != 0) put("updated", true)
                        if (usageMap != null) {
                            put("lastUsedMs", usageMap[pkg]?.lastTimeUsed ?: 0L)
                            put("foregroundMs", usageMap[pkg]?.totalTimeInForeground ?: 0L)
                            try {
                                put("installedMs", pm.getPackageInfo(pkg, 0).firstInstallTime)
                            } catch (_: Exception) {}
                        }
                        if (statsMgr != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            try {
                                val st = statsMgr.queryStatsForPackage(
                                    android.os.storage.StorageManager.UUID_DEFAULT, pkg,
                                    android.os.Process.myUserHandle())
                                put("appBytes", st.appBytes)
                                put("dataBytes", st.dataBytes)
                                put("cacheBytes", st.cacheBytes)
                            } catch (_: Exception) { /* app vanished or unreadable */ }
                        }
                    })
                }
                out.put("apps", arr)
            } catch (e: Exception) {
                out.put("error", e.message ?: "list_apps_failed")
            }
            send(out.toString())
        }.start()
    }

    /**
     * Opens Android's own "Do you want to uninstall this app?" prompt for an
     * exact package. Android never lets a normal app uninstall silently: the
     * system prompt is the confirmation step (the server's MCP tool may tap
     * its OK button through the accessibility service when asked to).
     * Refuses this app itself and system apps, which can't be uninstalled.
     */
    private fun handleUninstallApp(json: JSONObject) {
        val id = json.optString("id")
        if (id.isEmpty()) return
        val pkg = json.optString("package").trim()
        val reply = { ok: Boolean, extra: JSONObject.() -> Unit ->
            send(JSONObject().apply {
                put("type", "uninstall_app_result"); put("id", id); put("ok", ok); put("package", pkg); extra()
            }.toString())
        }
        if (pkg.isEmpty()) { reply(false) { put("error", "A package name is required") }; return }
        if (pkg == packageName) { reply(false) { put("error", "Refusing to uninstall Phone Remote itself") }; return }
        val info = try {
            packageManager.getApplicationInfo(pkg, 0)
        } catch (_: Exception) {
            reply(false) { put("error", "No installed app has package \"$pkg\" that Phone Remote can see (a typo, or an app with no launcher icon, which Android hides from it)") }; return
        }
        if (info.flags and android.content.pm.ApplicationInfo.FLAG_SYSTEM != 0) {
            reply(false) { put("error", "$pkg is a system app and can't be uninstalled") }; return
        }
        val name = try { packageManager.getApplicationLabel(info).toString() } catch (_: Exception) { pkg }
        @Suppress("DEPRECATION")
        val intent = Intent(Intent.ACTION_DELETE, android.net.Uri.parse("package:$pkg"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        // Same as open_app: the accessibility context is exempt from the
        // Android 10+ background activity-start limits.
        val ctx: Context = RemoteAccessibilityService.instance ?: this
        handler.post {
            try { ctx.startActivity(intent) } catch (_: Exception) {
                try { startActivity(intent) } catch (_: Exception) {}
            }
        }
        reply(true) { put("name", name) }
    }

    /**
     * Opens Android's "App info" page for an exact package — the page with
     * Storage → Clear cache / Clear data. A normal app can't clear another
     * app's data itself (CLEAR_APP_USER_DATA is system-only), so the MCP
     * clear_app_storage tool opens this page and taps through it.
     */
    private fun handleOpenAppSettings(json: JSONObject) {
        val id = json.optString("id")
        if (id.isEmpty()) return
        val pkg = json.optString("package").trim()
        val reply = { ok: Boolean, extra: JSONObject.() -> Unit ->
            send(JSONObject().apply {
                put("type", "open_app_settings_result"); put("id", id); put("ok", ok); put("package", pkg); extra()
            }.toString())
        }
        if (pkg.isEmpty()) { reply(false) { put("error", "A package name is required") }; return }
        val info = try {
            packageManager.getApplicationInfo(pkg, 0)
        } catch (_: Exception) {
            reply(false) { put("error", "No installed app has package \"$pkg\" that Phone Remote can see (a typo, or an app with no launcher icon, which Android hides from it)") }; return
        }
        val name = try { packageManager.getApplicationLabel(info).toString() } catch (_: Exception) { pkg }
        val intent = Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            android.net.Uri.parse("package:$pkg")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val ctx: Context = RemoteAccessibilityService.instance ?: this
        handler.post {
            try { ctx.startActivity(intent) } catch (_: Exception) {
                try { startActivity(intent) } catch (_: Exception) {}
            }
        }
        reply(true) {
            put("name", name)
            put("system", info.flags and android.content.pm.ApplicationInfo.FLAG_SYSTEM != 0)
            put("labels", settingsLabels())
        }
    }

    /**
     * The Settings app's own button labels in the phone's current language
     * ("Storage", "Clear cache", "Clear data", "OK" — or "स्टोरेज", "कैश साफ़
     * करें"… on a Hindi phone), read from Settings' string resources. The
     * server matches these so clear_app_storage works in any language.
     * Vendors keep most AOSP string names; any name a phone lacks is skipped.
     */
    private fun settingsLabels(): JSONObject {
        val out = JSONObject()
        val res = try {
            packageManager.getResourcesForApplication("com.android.settings")
        } catch (_: Exception) { null }
        fun collect(key: String, names: List<String>) {
            val arr = org.json.JSONArray()
            for (n in names) {
                try {
                    val rid = res?.getIdentifier(n, "string", "com.android.settings") ?: 0
                    if (rid != 0) res?.getString(rid)?.trim()?.takeIf { it.isNotEmpty() }?.let { arr.put(it) }
                } catch (_: Exception) {}
            }
            out.put(key, arr)
        }
        collect("storage", listOf("storage_settings_for_app", "storage_settings", "storage_label", "storage_usage_summary_title"))
        collect("clearCache", listOf("clear_cache_btn_text"))
        collect("clearData", listOf("clear_user_data_text", "clear_storage_btn_text", "clear_data_btn_text"))
        val ok = org.json.JSONArray()
        try { ok.put(android.content.res.Resources.getSystem().getString(android.R.string.ok)) } catch (_: Exception) {}
        try {
            val rid = res?.getIdentifier("dlg_ok", "string", "com.android.settings") ?: 0
            if (rid != 0) res?.getString(rid)?.let { ok.put(it) }
        } catch (_: Exception) {}
        out.put("ok", ok)
        return out
    }

    /**
     * Opens a named Android Settings page (all apps, one app's notifications,
     * Wi-Fi…). Only the fixed list below is reachable — callers pick a page
     * name, never an arbitrary intent. These actions are standard Android, so
     * they work across vendors; if a phone lacks a page, the main Settings
     * screen opens instead and the reply says so.
     * "pkg" pages need a package and point the page at that app.
     */
    private val settingsPages: Map<String, Pair<String, Boolean>> = mapOf(
        "settings" to (android.provider.Settings.ACTION_SETTINGS to false),
        "apps" to (android.provider.Settings.ACTION_APPLICATION_SETTINGS to false),
        "all_apps" to (android.provider.Settings.ACTION_MANAGE_ALL_APPLICATIONS_SETTINGS to false),
        "installed_apps" to (android.provider.Settings.ACTION_MANAGE_APPLICATIONS_SETTINGS to false),
        "app_info" to (android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS to true),
        "app_notifications" to ("android.settings.APP_NOTIFICATION_SETTINGS" to true),
        "overlay" to (android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION to true),
        "install_unknown_apps" to (android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES to true),
        "modify_system_settings" to (android.provider.Settings.ACTION_MANAGE_WRITE_SETTINGS to true),
        "all_files_access" to (android.provider.Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION to true),
        "alarms_reminders" to (android.provider.Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM to true),
        "open_by_default" to (android.provider.Settings.ACTION_APP_OPEN_BY_DEFAULT_SETTINGS to true),
        "app_language" to (android.provider.Settings.ACTION_APP_LOCALE_SETTINGS to true),
        "default_apps" to (android.provider.Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS to false),
        "home_app" to (android.provider.Settings.ACTION_HOME_SETTINGS to false),
        // Battery
        "battery" to (Intent.ACTION_POWER_USAGE_SUMMARY to false),
        "battery_saver" to (android.provider.Settings.ACTION_BATTERY_SAVER_SETTINGS to false),
        "battery_optimization" to (android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS to false),
        // Notifications and permissions
        "notifications" to ("android.settings.NOTIFICATION_SETTINGS" to false),
        "do_not_disturb" to ("android.settings.ZEN_MODE_SETTINGS" to false),
        "notification_access" to ("android.settings.ACTION_NOTIFICATION_LISTENER_SETTINGS" to false),
        "usage_access" to (android.provider.Settings.ACTION_USAGE_ACCESS_SETTINGS to false),
        "accessibility" to (android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS to false),
        "security" to (android.provider.Settings.ACTION_SECURITY_SETTINGS to false),
        "privacy" to (android.provider.Settings.ACTION_PRIVACY_SETTINGS to false),
        "location" to (android.provider.Settings.ACTION_LOCATION_SOURCE_SETTINGS to false),
        "accounts" to (android.provider.Settings.ACTION_SYNC_SETTINGS to false),
        // Connections
        "wifi" to (android.provider.Settings.ACTION_WIFI_SETTINGS to false),
        "bluetooth" to (android.provider.Settings.ACTION_BLUETOOTH_SETTINGS to false),
        "mobile_data" to (android.provider.Settings.ACTION_DATA_ROAMING_SETTINGS to false),
        "data_usage" to (android.provider.Settings.ACTION_DATA_USAGE_SETTINGS to false),
        "network_operator" to (android.provider.Settings.ACTION_NETWORK_OPERATOR_SETTINGS to false),
        "airplane_mode" to (android.provider.Settings.ACTION_AIRPLANE_MODE_SETTINGS to false),
        "hotspot" to ("android.settings.TETHER_SETTINGS" to false),
        "vpn" to (android.provider.Settings.ACTION_VPN_SETTINGS to false),
        "nfc" to (android.provider.Settings.ACTION_NFC_SETTINGS to false),
        "cast" to (android.provider.Settings.ACTION_CAST_SETTINGS to false),
        "connected_devices" to (android.provider.Settings.ACTION_WIRELESS_SETTINGS to false),
        // Display and sound
        "display" to (android.provider.Settings.ACTION_DISPLAY_SETTINGS to false),
        "dark_mode" to ("android.settings.DARK_THEME_SETTINGS" to false),
        "night_light" to (android.provider.Settings.ACTION_NIGHT_DISPLAY_SETTINGS to false),
        "sound" to (android.provider.Settings.ACTION_SOUND_SETTINGS to false),
        // System
        "storage" to (android.provider.Settings.ACTION_INTERNAL_STORAGE_SETTINGS to false),
        "date_time" to (android.provider.Settings.ACTION_DATE_SETTINGS to false),
        "language" to (android.provider.Settings.ACTION_LOCALE_SETTINGS to false),
        "keyboard" to (android.provider.Settings.ACTION_INPUT_METHOD_SETTINGS to false),
        "captions" to (android.provider.Settings.ACTION_CAPTIONING_SETTINGS to false),
        "print" to (android.provider.Settings.ACTION_PRINT_SETTINGS to false),
        "developer" to (android.provider.Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS to false),
        "about_phone" to (android.provider.Settings.ACTION_DEVICE_INFO_SETTINGS to false),
    )

    private fun handleOpenSettings(json: JSONObject) {
        val id = json.optString("id")
        if (id.isEmpty()) return
        val page = json.optString("page").trim()
        val pkg = json.optString("package").trim()
        val reply = { ok: Boolean, extra: JSONObject.() -> Unit ->
            send(JSONObject().apply {
                put("type", "open_settings_result"); put("id", id); put("ok", ok); put("page", page); extra()
            }.toString())
        }
        val (action, needsPkg) = settingsPages[page]
            ?: run { reply(false) { put("error", "Unknown page \"$page\"") }; return }
        var appName: String? = null
        if (needsPkg) {
            if (pkg.isEmpty()) { reply(false) { put("error", "Page \"$page\" needs a package") }; return }
            val info = try { packageManager.getApplicationInfo(pkg, 0) } catch (_: Exception) {
                reply(false) { put("error", "No installed app has package \"$pkg\" that Phone Remote can see (a typo, or an app with no launcher icon, which Android hides from it)") }; return
            }
            appName = try { packageManager.getApplicationLabel(info).toString() } catch (_: Exception) { pkg }
        }
        val intent = Intent(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        if (needsPkg) {
            when (page) {
                "app_notifications" -> {
                    intent.putExtra("android.provider.extra.APP_PACKAGE", pkg)
                    // Android 5–7 spelling.
                    intent.putExtra("app_package", pkg)
                    intent.putExtra("app_uid", try { packageManager.getApplicationInfo(pkg, 0).uid } catch (_: Exception) { 0 })
                }
                else -> intent.data = android.net.Uri.parse("package:$pkg")
            }
        }
        val fellBack = intent.resolveActivity(packageManager) == null
        val target = if (fellBack)
            Intent(android.provider.Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        else intent
        val ctx: Context = RemoteAccessibilityService.instance ?: this
        handler.post {
            try { ctx.startActivity(target) } catch (_: Exception) {
                try { startActivity(target) } catch (_: Exception) {}
            }
        }
        reply(true) {
            if (appName != null) { put("name", appName); put("package", pkg) }
            if (fellBack) put("fallback", true)
        }
    }

    /** Registers a file with MediaStore (fire and forget). */
    private fun scanIntoMediaStore(path: String) {
        try {
            android.media.MediaScannerConnection.scanFile(applicationContext, arrayOf(path), null, null)
        } catch (_: Exception) {}
    }

    /**
     * Opens a file or folder from shared storage, the file-system twin of
     * open_settings. A file is scanned into MediaStore (so it gets a content://
     * URI other apps may read) and handed to its default viewer, or to `package`
     * when given. A folder opens in the system Files app at that folder.
     */
    private fun handleOpenFile(json: JSONObject) {
        val id = json.optString("id")
        if (id.isEmpty()) return
        val pkg = json.optString("package").trim()
        val reply = { ok: Boolean, extra: JSONObject.() -> Unit ->
            send(JSONObject().apply {
                put("type", "open_file_result"); put("id", id); put("ok", ok); extra()
            }.toString())
        }
        val f = confinedFile(json.optString("path").trim())
            ?: run { reply(false) { put("error", "Path is outside shared storage ($phoneBase)") }; return }
        if (!f.exists()) { reply(false) { put("error", "Nothing exists at ${f.path}") }; return }
        val ctx: Context = RemoteAccessibilityService.instance ?: this
        val launch = { intent: Intent, extra: JSONObject.() -> Unit ->
            if (pkg.isNotEmpty()) intent.setPackage(pkg)
            val ri = packageManager.resolveActivity(intent, 0)
            if (ri == null) {
                reply(false) {
                    put("error", if (pkg.isNotEmpty()) "$pkg cannot open this" else "No installed app can open this")
                }
            } else {
                handler.post {
                    try { ctx.startActivity(intent) } catch (_: Exception) {
                        try { startActivity(intent) } catch (_: Exception) {}
                    }
                }
                reply(true) {
                    put("path", f.path)
                    put("app", ri.activityInfo?.packageName ?: "")
                    extra()
                }
            }
        }

        if (f.isDirectory) {
            // DocumentsUI understands a document id of "primary:<relative path>".
            val rel = f.path.removePrefix(java.io.File(phoneBase).canonicalPath).trimStart('/')
            val uri = android.provider.DocumentsContract.buildDocumentUri(
                "com.android.externalstorage.documents", "primary:$rel")
            val intent = Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "vnd.android.document/directory")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            launch(intent) { put("kind", "folder") }
            return
        }

        val ext = f.extension.lowercase()
        val mime = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
        try {
            android.media.MediaScannerConnection.scanFile(applicationContext, arrayOf(f.path), arrayOf(mime)) { _, uri ->
                if (uri == null) {
                    reply(false) { put("error", "Android could not index ${f.name}, so no app can be given access to it") }
                    return@scanFile
                }
                val intent = Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, mime)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                launch(intent) { put("kind", "file"); put("mime", mime) }
            }
        } catch (e: Exception) {
            reply(false) { put("error", e.message ?: "scan failed") }
        }
    }

    /**
     * share_file: hands one file to `package` through Android's Share action,
     * so a chat attachment needs no gallery browsing. It sends nothing: the
     * app shows its contact picker or a preview, and Send is still a tap.
     * `phone` (digits with country code) is WhatsApp's unofficial "jid" extra,
     * which opens that chat; if ignored, the contact picker appears instead.
     */
    private fun handleShareFile(json: JSONObject) {
        val id = json.optString("id")
        if (id.isEmpty()) return
        val reply = { ok: Boolean, extra: JSONObject.() -> Unit ->
            send(JSONObject().apply {
                put("type", "share_file_result"); put("id", id); put("ok", ok); extra()
            }.toString())
        }
        val fail = { msg: String -> reply(false) { put("error", msg) } }
        val pkg = json.optString("package").trim()
        if (pkg.isEmpty()) { fail("No app was named to share with"); return }
        val f = confinedFile(json.optString("path").trim())
            ?: run { fail("Path is outside shared storage ($phoneBase)"); return }
        if (!f.isFile) { fail("No file exists at ${f.path}"); return }
        val number = json.optString("phone").filter { it.isDigit() }
        val ext = f.extension.lowercase()
        val mime = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
        try {
            android.media.MediaScannerConnection.scanFile(applicationContext, arrayOf(f.path), arrayOf(mime)) { _, uri ->
                if (uri == null) {
                    fail("Android could not index ${f.name}, so no app can be given access to it")
                    return@scanFile
                }
                val intent = Intent(Intent.ACTION_SEND)
                    .setType(mime)
                    .putExtra(Intent.EXTRA_STREAM, uri)
                    .setPackage(pkg)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                // The read grant travels with clipData.
                intent.clipData = android.content.ClipData.newRawUri(f.name, uri)
                if (number.isNotEmpty()) intent.putExtra("jid", "$number@s.whatsapp.net")
                val ri = packageManager.resolveActivity(intent, 0)
                if (ri == null) {
                    fail("$pkg is not installed or does not accept this kind of file")
                    return@scanFile
                }
                // Same rationale as handleOpenApp: the accessibility service
                // context may start activities from the background.
                val ctx: Context = RemoteAccessibilityService.instance ?: this
                handler.post {
                    try {
                        try { ctx.startActivity(intent) } catch (_: Exception) { startActivity(intent) }
                        reply(true) {
                            put("path", f.path); put("mime", mime)
                            put("app", ri.activityInfo?.packageName ?: pkg)
                        }
                    } catch (e: Exception) {
                        fail(e.message ?: "Could not share the file")
                    }
                }
            }
        } catch (e: Exception) {
            fail(e.message ?: "scan failed")
        }
    }

    // Schemes that would let a caller reach into this app's own files or
    // fabricate an arbitrary component target. Everything else (https, tel,
    // mailto, geo, and app deep links like whatsapp://) is fair game.
    private val blockedUrlSchemes = setOf("file", "content", "intent", "javascript", "data", "android-app")

    /**
     * Opens a URL or app deep link. Often lets an agent skip the UI entirely —
     * jumping straight to a chat or a settings page beats tapping through
     * several screens and can't mis-tap.
     */
    /**
     * get_clipboard: a background service may not read the clipboard on
     * Android 10+, so flash the invisible ClipboardReadActivity, which reads it
     * once it is in front and closes. Replies exactly once: with the text, or
     * an error if it never got to the front (phone locked, Accessibility off).
     */
    private fun handleClipboard(json: JSONObject) {
        val id = json.optString("id")
        if (id.isEmpty()) return
        val replied = java.util.concurrent.atomic.AtomicBoolean(false)
        val reply = { r: ClipboardReadActivity.ClipResult ->
            if (replied.compareAndSet(false, true)) {
                send(JSONObject().apply {
                    put("type", "clipboard_result"); put("id", id)
                    if (r.error != null) {
                        put("ok", false); put("error", r.error)
                    } else {
                        put("ok", true)
                        put("kind", r.kind)
                        put("text", r.text ?: "")
                        if (r.label != null) put("label", r.label)
                        if (r.truncated) put("truncated", true)
                    }
                }.toString())
            }
        }
        val fail = { msg: String -> reply(ClipboardReadActivity.ClipResult(null, "empty", null, false, msg)) }
        ClipboardReadActivity.pending = reply
        val intent = Intent(this, ClipboardReadActivity::class.java).addFlags(
            Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION or
                Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS
        )
        // The accessibility service context may start activities from the
        // background; without it Android blocks the launch.
        val a11y = RemoteAccessibilityService.instance
        if (a11y == null) {
            ClipboardReadActivity.pending = null
            fail("Accessibility is off for Phone Remote, so it cannot read the clipboard. Ask the user to turn it back on.")
            return
        }
        handler.post {
            try { a11y.startActivity(intent) } catch (e: Exception) {
                ClipboardReadActivity.pending = null
                fail("Could not open the clipboard reader: ${e.message}")
            }
        }
        handler.postDelayed({
            if (!replied.get()) {
                ClipboardReadActivity.pending = null
                fail("The phone did not let Phone Remote read the clipboard. It is probably locked: ask the user to unlock it and try again.")
            }
        }, 4000)
    }

    /**
     * set_clipboard: unlike reading, Android lets a background app write the
     * clipboard, so this needs no screen and no text field. Android 13+ shows
     * its own small "copied" preview.
     */
    private fun handleSetClipboard(json: JSONObject) {
        val id = json.optString("id")
        if (id.isEmpty()) return
        val text = json.optString("text")
        handler.post {
            val result = JSONObject().apply { put("type", "set_clipboard_result"); put("id", id) }
            try {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
                cm.setPrimaryClip(android.content.ClipData.newPlainText("phone-remote", text))
                result.put("ok", true); result.put("length", text.length)
            } catch (e: Exception) {
                result.put("ok", false); result.put("error", e.message ?: "Could not set the clipboard")
            }
            send(result.toString())
        }
    }

    /**
     * set_volume: set a stream to an exact percent, or just read it when no
     * level is sent. Replies with the real step and maximum so the caller never
     * has to guess (the on-screen slider is gone in a moment). Ring and
     * notification can refuse under Do Not Disturb; that comes back as an error.
     */
    private fun handleSetVolume(json: JSONObject) {
        val id = json.optString("id")
        if (id.isEmpty()) return
        // Background thread: the step fallback below sleeps between steps.
        Thread {
            val result = JSONObject().apply { put("type", "set_volume_result"); put("id", id) }
            try {
                val am = getSystemService(Context.AUDIO_SERVICE) as android.media.AudioManager
                val name = json.optString("stream", "media")
                val stream = when (name) {
                    "media" -> android.media.AudioManager.STREAM_MUSIC
                    "ring" -> android.media.AudioManager.STREAM_RING
                    "alarm" -> android.media.AudioManager.STREAM_ALARM
                    else -> throw IllegalArgumentException("Unknown stream \"$name\" (use media, ring or alarm)")
                }
                val max = am.getStreamMaxVolume(stream)
                if (json.has("level") && !json.isNull("level")) {
                    val pct = json.optInt("level", 0).coerceIn(0, 100)
                    val target = Math.round(pct / 100.0 * max).toInt().coerceIn(0, max)
                    am.setStreamVolume(stream, target, android.media.AudioManager.FLAG_SHOW_UI)
                    // Some ROMs (realme ColorOS) silently ignore setStreamVolume
                    // for third-party apps: no exception, nothing changes. Verify,
                    // and fall back to single steps, which those ROMs still allow.
                    var cur = am.getStreamVolume(stream)
                    if (cur != target) {
                        val dir = if (target > cur)
                            android.media.AudioManager.ADJUST_RAISE
                        else android.media.AudioManager.ADJUST_LOWER
                        var guard = max + 2
                        while (cur != target && guard-- > 0) {
                            am.adjustStreamVolume(stream, dir, android.media.AudioManager.FLAG_SHOW_UI)
                            Thread.sleep(60)
                            val next = am.getStreamVolume(stream)
                            if (next == cur) break // refused, stop instead of spinning
                            cur = next
                        }
                    }
                    if (cur != target) {
                        throw IllegalStateException("The phone refused the volume change (wanted step $target of $max, stayed at step $cur).")
                    }
                }
                val now = am.getStreamVolume(stream)
                result.put("ok", true)
                result.put("stream", name)
                result.put("steps", now)
                result.put("max", max)
                result.put("percent", Math.round(now * 100.0 / max).toInt())
            } catch (e: Exception) {
                result.put("ok", false); result.put("error", e.message ?: "Could not set the volume")
            }
            send(result.toString())
        }.start()
    }

    private fun handleOpenUrl(json: JSONObject) {
        val id = json.optString("id")
        val url = json.optString("url").trim()
        val fail = { msg: String ->
            send(JSONObject().apply {
                put("type", "open_url_result"); put("id", id); put("ok", false); put("error", msg)
            }.toString())
        }
        try {
            val uri = android.net.Uri.parse(url)
            val scheme = uri.scheme?.lowercase()
            if (scheme.isNullOrEmpty()) { fail("URL has no scheme (try https://…)"); return }
            if (scheme in blockedUrlSchemes) { fail("Scheme \"$scheme\" is not allowed"); return }
            val intent = Intent(Intent.ACTION_VIEW, uri).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
            // Optional target app, for links two apps share (wa.me opens in
            // WhatsApp or WhatsApp Business).
            val pkg = json.optString("package").trim()
            if (pkg.isNotEmpty()) intent.setPackage(pkg)
            if (packageManager.resolveActivity(intent, 0) == null) {
                fail(
                    if (pkg.isEmpty()) "No installed app can open \"$scheme\" links"
                    else "$pkg is not installed or cannot open this link"
                )
                return
            }
            // Same rationale as handleOpenApp: the accessibility service context
            // is exempt from Android 10+ background activity-start limits.
            val ctx: Context = RemoteAccessibilityService.instance ?: this
            handler.post {
                try { ctx.startActivity(intent) } catch (_: Exception) {
                    try { startActivity(intent) } catch (_: Exception) {}
                }
            }
            send(JSONObject().apply {
                put("type", "open_url_result"); put("id", id); put("ok", true); put("url", url)
            }.toString())
        } catch (e: Exception) {
            fail(e.message ?: "Could not open the URL")
        }
    }

    // Launch an app by fuzzy label match (e.g. "youtube") or exact package name.
    private fun handleOpenApp(json: JSONObject) {
        val id = json.optString("id")
        val pkgArg = json.optString("package").trim()
        val query = json.optString("query").trim()
        Thread {
            try {
                val pm = packageManager
                var pkg: String? = pkgArg.ifEmpty { null }
                var label: String? = null

                if (pkg == null && query.isNotEmpty()) {
                    val mainIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                    val q = query.lowercase()
                    val best = pm.queryIntentActivities(mainIntent, 0)
                        .mapNotNull { ri ->
                            val lbl = ri.loadLabel(pm)?.toString() ?: return@mapNotNull null
                            val p = ri.activityInfo.packageName
                            val l = lbl.lowercase()
                            val score = when {
                                l == q            -> 4
                                l.startsWith(q)   -> 3
                                l.contains(q)     -> 2
                                p.lowercase().contains(q) -> 1
                                else              -> 0
                            }
                            if (score > 0) Triple(score, lbl, p) else null
                        }
                        .maxByOrNull { it.first }
                    if (best != null) { label = best.second; pkg = best.third }
                }

                if (pkg == null) {
                    send(JSONObject().apply {
                        put("type", "open_app_result"); put("id", id); put("ok", false)
                        put("error", "No installed app matches \"$query\"")
                    }.toString())
                    return@Thread
                }
                val launch = pm.getLaunchIntentForPackage(pkg)
                if (launch == null) {
                    send(JSONObject().apply {
                        put("type", "open_app_result"); put("id", id); put("ok", false)
                        put("error", "\"$pkg\" has no launcher and can't be opened")
                    }.toString())
                    return@Thread
                }
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                // Launch via the AccessibilityService context when available —
                // accessibility services are exempt from the background
                // activity-start restrictions that block a plain Service on
                // Android 10+, so this is the reliable path.
                val ctx: Context = RemoteAccessibilityService.instance ?: this
                handler.post {
                    try { ctx.startActivity(launch) } catch (_: Exception) {
                        try { startActivity(launch) } catch (_: Exception) {}
                    }
                }
                send(JSONObject().apply {
                    put("type", "open_app_result"); put("id", id); put("ok", true)
                    put("launched", label ?: pkg); put("package", pkg)
                }.toString())
            } catch (e: Exception) {
                send(JSONObject().apply {
                    put("type", "open_app_result"); put("id", id); put("ok", false)
                    put("error", e.message ?: "Launch failed")
                }.toString())
            }
        }.start()
    }

    private fun handleCamera(json: JSONObject) {
        when (json.optString("type")) {
            "camera_start" -> {
                if (checkSelfPermission(android.Manifest.permission.CAMERA)
                        != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    send(JSONObject().apply {
                        put("type", "camera_error")
                        put("reason", "permission_denied")
                    }.toString())
                    return
                }
                _cameraFront = json.optBoolean("front", true)
                CameraForegroundService.instance?.stopCamera()
                startService(Intent(this, CameraForegroundService::class.java))
                handler.postDelayed({ openCamera(_cameraFront) }, 300)
            }
            "camera_stop" -> stopCamera()
            "camera_flip" -> {
                _cameraFront = !_cameraFront
                CameraForegroundService.instance?.stopCamera()
                handler.postDelayed({ openCamera(_cameraFront) }, 300)
            }
        }
    }

    // camera_streaming is sent only once frames are actually flowing, so the
    // browser's "starting" state means something and failures surface as errors.
    private fun openCamera(front: Boolean) {
        val svc = CameraForegroundService.instance
        if (svc == null) {
            send("""{"type":"camera_error","reason":"service_unavailable"}""")
            return
        }
        svc.startCamera(
            front,
            onStarted = {
                handler.post {
                    send(JSONObject().apply {
                        put("type", "camera_streaming")
                        put("front", front)
                    }.toString())
                }
            },
            onError = { reason ->
                handler.post {
                    stopService(Intent(this, CameraForegroundService::class.java))
                    send(JSONObject().apply {
                        put("type", "camera_error")
                        put("reason", reason)
                    }.toString())
                }
            },
        ) { jpegBytes ->
            if (!JPEG_FALLBACK) return@startCamera  // camera goes over WebRTC only
            val now = System.currentTimeMillis()
            if (now - lastCameraFrameMs < 83L) return@startCamera  // 12fps cap
            if ((ws?.queueSize() ?: 1L) > 0L) return@startCamera   // drop if wire busy
            lastCameraFrameMs = now
            val payload = ByteArray(jpegBytes.size + 1)
            payload[0] = 0x02  // camera frame type marker
            jpegBytes.copyInto(payload, destinationOffset = 1)
            sendBinary(ByteString.of(*payload))
        }
    }

    private fun stopCamera() {
        stopCameraRtc()
        CameraForegroundService.instance?.stopCamera()
        stopService(Intent(this, CameraForegroundService::class.java))
        send("""{"type":"camera_stopped"}""")
    }

    private fun handleScreenshot(s: E2e.Session? = null) {
        fun reply(text: String) = if (s == null) send(text) else sealTo(s, text)
        val svc = RemoteAccessibilityService.instance
        if (svc == null) {
            reply("""{"type":"screenshot_error","reason":"accessibility_not_enabled"}""")
            return
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            reply("""{"type":"screenshot_error","reason":"requires_android_12"}""")
            return
        }
        // If the display timed out mid-session, a capture is just a black
        // frame. Wake the screen first, give it a beat to light up, then
        // capture — remote control shouldn't die because the screen dozed.
        val pm = getSystemService(android.content.Context.POWER_SERVICE) as android.os.PowerManager
        if (!pm.isInteractive) {
            try {
                @Suppress("DEPRECATION")
                val wl = pm.newWakeLock(
                    android.os.PowerManager.SCREEN_BRIGHT_WAKE_LOCK
                        or android.os.PowerManager.ACQUIRE_CAUSES_WAKEUP
                        or android.os.PowerManager.ON_AFTER_RELEASE,
                    "phoneremote:screenshot"
                )
                wl.acquire(10_000)
            } catch (_: Exception) {}
            handler.postDelayed({ doCapture(svc, s) }, 800)
            return
        }
        doCapture(svc, s)
    }

    private fun doCapture(svc: RemoteAccessibilityService, s: E2e.Session?) {
        svc.captureScreenshot { jpegBytes ->
            if (jpegBytes.isEmpty()) {
                val error = """{"type":"screenshot_error","reason":"capture_failed"}"""
                if (s == null) send(error) else sealTo(s, error)
                return@captureScreenshot
            }
            if (s != null) {
                sealTo(s, """{"type":"screenshot_result"}""", jpegBytes)
                return@captureScreenshot
            }
            val payload = ByteArray(jpegBytes.size + 1)
            payload[0] = 0x03
            jpegBytes.copyInto(payload, destinationOffset = 1)
            sendBinary(ByteString.of(*payload))
        }
    }

    private fun handleFlash(count: Int) {
        Thread {
            try {
                val cm = getSystemService(Context.CAMERA_SERVICE) as android.hardware.camera2.CameraManager
                val cameraId = cm.cameraIdList.firstOrNull { id ->
                    cm.getCameraCharacteristics(id)
                        .get(android.hardware.camera2.CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
                }
                if (cameraId == null) {
                    android.util.Log.e("PhoneRemote", "Flash: no camera with flash found")
                    return@Thread
                }
                val n = count.coerceIn(1, 10)
                android.util.Log.d("PhoneRemote", "Flash: blinking $n times on camera $cameraId")
                repeat(n) { i ->
                    cm.setTorchMode(cameraId, true)
                    Thread.sleep(200)
                    cm.setTorchMode(cameraId, false)
                    if (i < n - 1) Thread.sleep(200)
                }
            } catch (e: Exception) {
                android.util.Log.e("PhoneRemote", "Flash failed: ${e.javaClass.simpleName}: ${e.message}")
            }
        }.start()
    }

    private fun handleRing() {
        try {
            val am = getSystemService(Context.AUDIO_SERVICE) as android.media.AudioManager
            // Force alarm stream volume to max so it plays even in silent/DND mode
            val maxVol = am.getStreamMaxVolume(android.media.AudioManager.STREAM_ALARM)
            am.setStreamVolume(android.media.AudioManager.STREAM_ALARM, maxVol, 0)

            val uri = android.media.RingtoneManager.getDefaultUri(android.media.RingtoneManager.TYPE_ALARM)
                ?: android.media.RingtoneManager.getDefaultUri(android.media.RingtoneManager.TYPE_RINGTONE)
            val ringtone = android.media.RingtoneManager.getRingtone(this, uri)
            if (ringtone == null) {
                val tg = android.media.ToneGenerator(android.media.AudioManager.STREAM_ALARM, 100)
                tg.startTone(android.media.ToneGenerator.TONE_PROP_BEEP2, 5000)
                handler.postDelayed({ tg.release() }, 5500)
                return
            }
            ringtone.audioAttributes = android.media.AudioAttributes.Builder()
                .setUsage(android.media.AudioAttributes.USAGE_ALARM)
                .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            ringtone.play()
            handler.postDelayed({ ringtone.stop() }, 5000)
        } catch (e: Exception) {
            android.util.Log.e("PhoneRemote", "Ring failed: ${e.javaClass.simpleName}: ${e.message}")
        }
    }

    private fun handleScreenCapture(json: JSONObject) {
        when (json.optString("type")) {
            "stream_start" -> {
                streamRequested = true
                startScreenStreaming()
            }
            "stream_stop" -> stopScreenStreaming()
        }
    }

    private fun showProjectionPromptNotification() {
        val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            action = ACTION_REQUEST_PROJECTION
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        } ?: return
        val pi = PendingIntent.getActivity(
            this, 99, launch,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        // High-priority notification with full-screen intent:
        // - If phone screen is on → fires as a heads-up banner AND tries to launch the activity directly
        // - If phone screen is off → appears on lock screen so user can tap it
        // - USE_FULL_SCREEN_INTENT permission (added to manifest) enables the auto-launch behaviour
        val notif = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Screen Recording Permission Required")
            .setContentText("Tap to allow screen sharing and start streaming")
            .setSmallIcon(android.R.drawable.ic_menu_camera)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_CALL)   // treated like an incoming call — highest visibility
            .setContentIntent(pi)
            .setFullScreenIntent(pi, true)                   // auto-launches activity when screen is on
            .setAutoCancel(true)
            .build()
        (getSystemService(NOTIFICATION_SERVICE) as NotificationManager).notify(NOTIF_ID_PROMPT, notif)

        // Also update the ALWAYS-VISIBLE foreground service notification (works even if POST_NOTIFICATIONS
        // was denied, because foreground notifications can never be fully blocked by the user).
        val mgr = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        mgr.notify(NOTIF_ID, buildNotification("Tap to allow screen recording ▶", serverUrl, pi))
    }

    // ── Notification ──────────────────────────────────────────────────────────

    fun updateNotification(status: String, url: String = serverUrl) {
        val mgr = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        mgr.notify(NOTIF_ID, buildNotification(status, url))
    }

    private fun showForeground(status: String, url: String) {
        val notif = buildNotification(status, url)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    private fun buildNotification(
        status: String,
        url: String,
        customTapIntent: PendingIntent? = null
    ): Notification {
        val tap = customTapIntent ?: PendingIntent.getActivity(
            this, 0,
            packageManager.getLaunchIntentForPackage(packageName),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stopIntent = PendingIntent.getService(
            this, 1,
            Intent(this, ConnectionForegroundService::class.java).apply {
                action = ACTION_STOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Phone Remote")
            .setContentText("Connection Service is running")
            .setSubText(status)
            .setSmallIcon(android.R.drawable.ic_menu_share)
            .setOngoing(true)
            .setContentIntent(tap)
            .addAction(android.R.drawable.ic_delete, "Stop", stopIntent)
            .build()
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                CHANNEL_ID, "Connection Service", NotificationManager.IMPORTANCE_MIN
            )
            ch.description = "Keeps Phone Remote running in the background"
            ch.setShowBadge(false)
            getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
        }
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    override fun onTaskRemoved(rootIntent: Intent?) {
        // App swiped from recents — service keeps running (stopWithTask="false" in manifest)
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        instance = null
        E2e.dropSessions()
        cancelReconnect()
        netCallback?.let {
            try { (getSystemService(CONNECTIVITY_SERVICE) as android.net.ConnectivityManager).unregisterNetworkCallback(it) } catch (_: Exception) {}
        }
        netCallback = null
        stopLocationUpdates()
        // Logout, the notification's Stop, or a removed device: nobody can
        // watch anymore, so don't leave the screen or camera being captured.
        streamRequested = false
        rtcScreen?.release()
        rtcScreen = null
        rtcCamera?.release()
        rtcCamera = null
        ScreenCaptureService.instance?.stop()
        CameraForegroundService.instance?.stopCamera()
        try { stopService(Intent(this, CameraForegroundService::class.java)) } catch (_: Exception) {}
        ws?.close(1000, "service destroyed")
        client?.dispatcher?.executorService?.shutdown()
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }
}

/** Plain sockets with TCP_NODELAY; OkHttp layers TLS on top. */
private class NoDelaySocketFactory : javax.net.SocketFactory() {
    private val base = javax.net.SocketFactory.getDefault()

    private fun java.net.Socket.noDelay(): java.net.Socket = apply {
        try { tcpNoDelay = true } catch (_: Exception) {}
    }

    override fun createSocket(): java.net.Socket = base.createSocket().noDelay()
    override fun createSocket(host: String?, port: Int): java.net.Socket =
        base.createSocket(host, port).noDelay()
    override fun createSocket(host: String?, port: Int, localHost: java.net.InetAddress?, localPort: Int): java.net.Socket =
        base.createSocket(host, port, localHost, localPort).noDelay()
    override fun createSocket(host: java.net.InetAddress?, port: Int): java.net.Socket =
        base.createSocket(host, port).noDelay()
    override fun createSocket(address: java.net.InetAddress?, port: Int, localAddress: java.net.InetAddress?, localPort: Int): java.net.Socket =
        base.createSocket(address, port, localAddress, localPort).noDelay()
}
