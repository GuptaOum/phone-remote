import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from './AuthContext';
import { E2eChannel } from '../e2e/channel';
import { store as e2eStore } from '../e2e/store';

// What an unpaired browser may still ask for: enough to find a lost phone nearby.
const UNPAIRED_OK = new Set(['ring', 'flash']);

const DeviceContext = createContext(null);

// The server answers {type:'ping'} with a pong, so a socket that has left one
// unanswered this long is half-open (sleep, NAT drop). Measured from the ping, not
// from the last message: browsers run a background tab's timers once a minute,
// and a minute without asking is not a minute without an answer.
const PING_INTERVAL_MS = 15000;
const SILENT_SOCKET_MS = 40000;
const RECONNECT_DELAY_MS = 2500;
const DEFAULT_ICE = [{ urls: 'stun:stun.l.google.com:19302' }];

export function DeviceProvider({ children }) {
  const { token, api, logout } = useAuth();
  const [devices, setDevices] = useState([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState(() => {
    // Check URL param first, then localStorage
    const params = new URLSearchParams(window.location.search);
    return params.get('device') || localStorage.getItem('pr_device') || '';
  });
  const [wsStatus, setWsStatus] = useState('disconnected');
  const [phoneOnline, setPhoneOnline] = useState(false);
  const [screenSize, setScreenSize] = useState({ width: 1080, height: 1920 });
  const [lastLocation, setLastLocation] = useState(null);
  // End-to-end encryption with the selected phone, for the header badge.
  const [pairKnown, setPairKnown] = useState(null); // device whose pairing has been read
  const [e2e, setE2e] = useState({ status: 'off', required: false, reason: null, pairing: null });
  const [phoneInfo, setPhoneInfo] = useState({ e2e: false, privateMode: false });
  const [epoch, setEpoch] = useState(0); // bump to reconnect after pairing changes

  const socketRef = useRef(null);
  const channelRef = useRef(null);
  const listenersRef = useRef(new Set());
  // ICE servers for WebRTC (STUN + our TURN relay with short-lived
  // credentials), sent by the server on every (re)registration.
  const iceServersRef = useRef(DEFAULT_ICE);
  const logoutRef = useRef(logout);
  logoutRef.current = logout;

  // Save selected device in localStorage & update URL if needed
  useEffect(() => {
    if (selectedDeviceId) {
      localStorage.setItem('pr_device', selectedDeviceId);
    } else {
      localStorage.removeItem('pr_device');
    }
  }, [selectedDeviceId]);

  const emit = useCallback((msg) => {
    listenersRef.current.forEach((fn) => fn(msg));
  }, []);

  // Fetch devices list
  const refreshDevices = useCallback(async () => {
    if (!token) return [];
    try {
      const res = await api('/api/devices');
      const data = await res.json();
      const list = data.devices || [];
      setDevices(list);

      // Select the first device when nothing is selected, or when the
      // selected one was removed from the account.
      if (!selectedDeviceId || !list.some((d) => d.id === selectedDeviceId)) {
        setSelectedDeviceId(list.length > 0 ? list[0].id : '');
      }
      return list;
    } catch (e) {
      console.error('Error fetching devices:', e);
      return [];
    }
  }, [token, api, selectedDeviceId]);

  // Initial fetch and poll
  useEffect(() => {
    if (token) {
      refreshDevices();
      const interval = setInterval(refreshDevices, 8000);
      return () => clearInterval(interval);
    }
  }, [token, refreshDevices]);

  // WebSocket Manager
  useEffect(() => {
    // Nothing known about a newly selected device until its socket says so.
    setPhoneOnline(false);
    setLastLocation(null);
    setPhoneInfo({ e2e: false, privateMode: false });
    setE2e({ status: 'off', required: e2eStore.marked(selectedDeviceId), reason: null, pairing: null });

    if (!token || !selectedDeviceId) {
      setWsStatus('disconnected');
      return;
    }

    let active = true;
    let reconnectTimeout = null;
    let pingInterval = null;
    let unansweredSince = 0; // when we first pinged without hearing anything back

    const channel = new E2eChannel({
      deviceId: selectedDeviceId,
      store: e2eStore,
      send: (obj) => {
        const ws = socketRef.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) return false;
        ws.send(JSON.stringify(obj));
        return true;
      },
      deliver: (msg, bytes) => {
        if (!active) return;
        if (msg.type === 'location') setLastLocation(msg);
        // Sealed by the phone, so the server cannot fake it.
        if (msg.type === 'caps' && 'private' in msg) setPhoneInfo((p) => ({ ...p, privateMode: !!msg.private }));
        if (msg.type === 'private_mode') setPhoneInfo((p) => ({ ...p, privateMode: !!msg.on }));
        if (msg.type === 'screenshot_result') {
          emit({ type: 'binary_frame', typeByte: 0x03, payload: bytes, blob: new Blob([bytes], { type: 'image/jpeg' }) });
        } else {
          emit(msg.type === 'pf_chunk' ? { ...msg, bytes } : msg);
        }
      },
      onChange: () => setE2e({
        status: channel.status, required: channel.required, reason: channel.reason, pairing: channel.pairing,
      }),
    });
    channelRef.current = channel;

    const scheduleReconnect = () => {
      if (!active || reconnectTimeout) return;
      reconnectTimeout = setTimeout(() => {
        reconnectTimeout = null;
        connect();
      }, RECONNECT_DELAY_MS);
    };

    const connect = () => {
      if (!active) return;
      setWsStatus('connecting');

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws`;

      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      socketRef.current = ws;
      unansweredSince = 0;

      ws.onopen = () => {
        if (!active || socketRef.current !== ws) return;
        setWsStatus('connected');
        // Authenticate first
        ws.send(JSON.stringify({ type: 'auth', token }));
      };

      ws.onmessage = (event) => {
        if (!active || socketRef.current !== ws) return;
        unansweredSince = 0;
        if (event.data instanceof ArrayBuffer) {
          if (channel.required) return; // pictures come encrypted, or not at all
          const bytes = new Uint8Array(event.data);
          const typeByte = bytes[0];
          // Ack live frames on arrival: the server holds back new frames
          // while two are unacknowledged, so stale ones never queue up.
          if ((typeByte === 0x01 || typeByte === 0x02) && ws.readyState === WebSocket.OPEN) {
            ws.send(typeByte === 0x01 ? '{"type":"fa","k":1}' : '{"type":"fa","k":2}');
          }
          const payload = bytes.subarray(1);
          const blob = new Blob([payload], { type: 'image/jpeg' });
          emit({ type: 'binary_frame', typeByte, buffer: event.data, payload, blob });
          return;
        }

        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch (e) {
          console.error('WebSocket parse error:', e);
          return;
        }
        if (msg.type === 'e2e' || msg.type === 'e2e_hs' || (msg.type === 'rtc_answer' && channel.required)) {
          channel.receive(msg);
          return;
        }
        // Paired: anything else the server says in the clear is not from the phone.
        if (!channel.acceptsPlain(msg.type)) return;

        if (msg.type === 'auth_ok') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'register', role: 'browser', deviceId: selectedDeviceId, frameAck: true }));
          }
        } else if (msg.type === 'auth_error') {
          // Token rejected (expired/revoked) — reconnecting with it would loop forever.
          active = false;
          logoutRef.current?.();
          return;
        } else if (msg.type === 'phone_connected') {
          // Once paired, Private mode is believed only from the sealed line (see deliver).
          setPhoneInfo((p) => ({ e2e: !!msg.e2e, privateMode: channel.required ? p.privateMode : !!msg.privateMode }));
          if (msg.screenW && msg.screenH) {
            setScreenSize({ width: msg.screenW, height: msg.screenH });
          }
          if (channel.required) {
            // The pages may talk to the phone only once the line is encrypted.
            setPhoneOnline(false);
            channel.connect(() => {
              if (!active || socketRef.current !== ws) return;
              setPhoneOnline(true);
              emit(msg);
            });
            return;
          }
          setPhoneOnline(true);
        } else if (msg.type === 'private_mode' && !channel.required) {
          setPhoneInfo((p) => ({ ...p, privateMode: !!msg.on }));
        } else if (msg.type === 'phone_disconnected') {
          channel.drop();
          setPhoneOnline(false);
          setLastLocation(null);
        } else if (msg.type === 'device_offline') {
          if (!msg.deviceId || msg.deviceId === selectedDeviceId) {
            channel.drop();
            setPhoneOnline(false);
            setLastLocation(null);
          }
        } else if (msg.type === 'device_online') {
          if (msg.deviceId === selectedDeviceId && !channel.required) {
            setPhoneOnline(true);
          }
        } else if (msg.type === 'rtc_config') {
          if (Array.isArray(msg.iceServers) && msg.iceServers.length) iceServersRef.current = msg.iceServers;
          return;
        } else if (msg.type === 'location') {
          setLastLocation(msg);
        } else if (msg.type === 'pong') {
          return;
        }
        emit(msg);
      };

      ws.onclose = () => {
        if (!active || socketRef.current !== ws) return;
        channel.drop();
        setWsStatus('disconnected');
        setPhoneOnline(false);
        emit({ type: '_ws_closed' });
        scheduleReconnect();
      };

      ws.onerror = (err) => {
        console.error('WebSocket error:', err);
        ws.close();
      };
    };

    // The line is dead but the socket does not know: close() would wait for a
    // close handshake that never comes, so report the loss and reconnect ourselves.
    const abandon = () => {
      const ws = socketRef.current;
      if (!ws) return;
      socketRef.current = null;
      try { ws.close(); } catch (_) {}
      channel.drop();
      setWsStatus('disconnected');
      setPhoneOnline(false);
      emit({ type: '_ws_closed' });
      scheduleReconnect();
    };

    pingInterval = setInterval(() => {
      const ws = socketRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (!unansweredSince) unansweredSince = Date.now();
      else if (Date.now() - unansweredSince > SILENT_SOCKET_MS) return abandon();
      ws.send(JSON.stringify({ type: 'ping' }));
    }, PING_INTERVAL_MS);

    // Network came back, or the user came back to the tab — don't sit out the
    // rest of the reconnect delay.
    const handleOnline = () => {
      const ws = socketRef.current;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
      if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
      }
      connect();
    };
    const handleVisible = () => { if (!document.hidden) handleOnline(); };
    // Not before we know whether this phone is paired: that decides what may
    // be sent in the clear.
    channel.load().then(() => {
      if (!active) return;
      setPairKnown(selectedDeviceId);
      window.addEventListener('online', handleOnline);
      document.addEventListener('visibilitychange', handleVisible);
      window.addEventListener('offline', abandon); // this computer lost its network
      connect();
    });

    return () => {
      active = false;
      channel.close();
      if (channelRef.current === channel) channelRef.current = null;
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisible);
      window.removeEventListener('offline', abandon);
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
      clearInterval(pingInterval);
      const ws = socketRef.current;
      socketRef.current = null;
      if (ws) ws.close();
    };
  }, [token, selectedDeviceId, emit, epoch]);

  // Send to the phone: encrypted when it is paired with this browser.
  // `bytes` (file data) can only go encrypted.
  const sendRaw = useCallback((obj, bytes) => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    if (channelRef.current?.required) return channelRef.current.transmit(obj, bytes);
    if (!UNPAIRED_OK.has(obj.type)) return false;
    ws.send(JSON.stringify(obj));
    return true;
  }, []);

  const sendControl = useCallback((action, data = {}) => {
    sendRaw({ type: 'control', action, ...data });
  }, [sendRaw]);

  const startPairing = useCallback(() => channelRef.current?.startPairing(), []);
  const cancelPairing = useCallback(() => channelRef.current?.cancelPairing(), []);
  const confirmPairing = useCallback(async (typed) => {
    if (!(await channelRef.current?.confirmPairing(typed))) return false;
    setEpoch((n) => n + 1);
    return true;
  }, []);
  const unpair = useCallback(async (options) => {
    const done = await channelRef.current?.unpair(options);
    if (done) setEpoch((n) => n + 1);
    return !!done;
  }, []);

  // The phone is there, but refuses this browser's encrypted line.
  const notApproved = e2e.required && e2e.status === 'failed'
    && (e2e.reason === 'unknown_browser' || e2e.reason === 'lost_key');

  // This browser may use a phone only once the two have shared a code.
  const paired = !!selectedDeviceId && e2e.required;
  const needsPairing = !!selectedDeviceId && !e2e.required && pairKnown === selectedDeviceId;

  const getRtcConfig = useCallback(() => ({ iceServers: iceServersRef.current }), []);

  // Add message listener for specific pages
  const addListener = useCallback((callback) => {
    listenersRef.current.add(callback);
    return () => listenersRef.current.delete(callback);
  }, []);

  return (
    <DeviceContext.Provider
      value={{
        devices,
        selectedDeviceId,
        setSelectedDeviceId,
        refreshDevices,
        wsStatus,
        phoneOnline,
        screenSize,
        lastLocation,
        sendControl,
        sendRaw,
        addListener,
        getRtcConfig,
        e2e,
        phoneInfo,
        startPairing,
        confirmPairing,
        cancelPairing,
        unpair,
        notApproved,
        paired,
        needsPairing,
      }}
    >
      {children}
    </DeviceContext.Provider>
  );
}

export function useDevice() {
  const context = useContext(DeviceContext);
  if (!context) throw new Error('useDevice must be used within a DeviceProvider');
  return context;
}
