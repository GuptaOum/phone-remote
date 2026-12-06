import React, { useState, useEffect, useRef } from 'react';
import { useDevice } from '../context/DeviceContext';
import { useRtcStream } from '../hooks/useRtcStream';
import { NoPhone } from '../components/NoPhone';
import { Empty } from '../components/ui';
import {
  Play, Square, ArrowLeft, Home, Layers, Power, Volume2, Volume1, Camera, Bell, Zap, SendHorizontal, Loader2,
  ChevronUp, ChevronDown, ChevronLeft, ChevronRight, CircleDot,
} from 'lucide-react';

// sessionStorage holds the id of the device this tab is streaming, so a page
// refresh resumes that device's stream (and only that one).
const INTENT_KEY = 'pr_streaming';
const START_TIMEOUT_MS = 15000;
const STOP_FRAME_SUPPRESS_MS = 1500;

const STREAM_ERRORS = {
  permission_denied: 'Screen-recording permission was denied on the phone.',
  projection_stopped: 'Screen sharing was stopped on the phone.',
  phone_offline: 'The phone is offline.',
  capture_failed: 'The phone could not start screen capture. Try again.',
};

export default function MirrorPage() {
  const {
    selectedDeviceId,
    phoneOnline,
    wsStatus,
    sendControl,
    sendRaw,
    addListener,
  } = useDevice();

  const [streaming, setStreaming] = useState(false);
  // Shape of what the phone is sending (portrait, or landscape for a rotated
  // video/game): the phone frame on screen follows it.
  const [frameSize, setFrameSize] = useState({ w: 9, h: 19.5 });
  const [streamStarting, setStreamStarting] = useState(false);
  const [streamError, setStreamError] = useState('');
  const [notice, setNotice] = useState('');
  const [typeText, setTypeText] = useState('');
  const [pressSubmit, setPressSubmit] = useState(false);
  const [usePaste, setUsePaste] = useState(false);
  const [takingScreenshot, setTakingScreenshot] = useState(false);

  const canvasRef = useRef(null);
  const videoRef = useRef(null);
  const frameSizeRef = useRef({ w: 9, h: 19.5 });
  const syncFrameSize = (w, h) => {
    if (!w || !h) return;
    const cur = frameSizeRef.current;
    if (cur.w === w && cur.h === h) return;
    frameSizeRef.current = { w, h };
    setFrameSize({ w, h });
  };
  const pointerStartRef = useRef(null);
  const suppressFramesUntilRef = useRef(0);
  const renderingRef = useRef(false);
  const latestBlobRef = useRef(null);
  const streamingRef = useRef(false);
  const startingRef = useRef(false);
  const startingTimeoutRef = useRef(null);
  const screenshotTimeoutRef = useRef(null);
  const noticeTimeoutRef = useRef(null);

  const hasIntent = () => !!selectedDeviceId && sessionStorage.getItem(INTENT_KEY) === selectedDeviceId;
  const setIntent = () => sessionStorage.setItem(INTENT_KEY, selectedDeviceId);
  const clearIntent = () => {
    if (sessionStorage.getItem(INTENT_KEY) === selectedDeviceId) sessionStorage.removeItem(INTENT_KEY);
  };

  const showNotice = (text) => {
    setNotice(text);
    clearTimeout(noticeTimeoutRef.current);
    noticeTimeoutRef.current = setTimeout(() => setNotice(''), 5000);
  };

  // WebRTC video (direct or via our TURN relay); JPEG on the canvas is the
  // instant start and the fallback. Touch input always goes to the canvas, so
  // keep its pixel size in step with the video (rotation while on WebRTC).
  const rtc = useRtcStream('screen', videoRef, {
    // Keep retrying WebRTC after a fallback while this tab is streaming.
    shouldRetry: () => streamingRef.current || startingRef.current,
    onVideoFrame: (video) => {
      if (!streamingRef.current && startingRef.current) markStreaming();
      const canvas = canvasRef.current;
      if (canvas && video.videoWidth && (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight)) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
      }
      syncFrameSize(video.videoWidth, video.videoHeight);
    },
  });

  // High-performance direct canvas frame renderer
  // Discards intermediate frames while rendering to guarantee absolute latest frame with zero queue delay
  const drawLatestFrame = () => {
    if (renderingRef.current || !latestBlobRef.current) return;
    const blob = latestBlobRef.current;
    latestBlobRef.current = null;
    renderingRef.current = true;

    createImageBitmap(blob)
      .then((bitmap) => {
        const canvas = canvasRef.current;
        if (canvas && streamingRef.current && Date.now() >= suppressFramesUntilRef.current) {
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
          }
          syncFrameSize(bitmap.width, bitmap.height);
          const ctx = canvas.getContext('2d');
          ctx.drawImage(bitmap, 0, 0);
        }
        bitmap.close();
      })
      .catch(() => {
        // Suppress decode errors on rapid/aborted frames
      })
      .finally(() => {
        renderingRef.current = false;
        // If a fresher frame arrived while decoding, draw it immediately!
        if (latestBlobRef.current && Date.now() >= suppressFramesUntilRef.current) {
          drawLatestFrame();
        }
      });
  };

  const clearView = () => {
    pointerStartRef.current = null;
    latestBlobRef.current = null;
    const canvas = canvasRef.current;
    if (canvas) {
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  };

  const setOff = () => {
    rtc.stop();
    streamingRef.current = false;
    startingRef.current = false;
    setStreaming(false);
    setStreamStarting(false);
    if (startingTimeoutRef.current) clearTimeout(startingTimeoutRef.current);
    clearView();
  };

  const markStreaming = () => {
    startingRef.current = false;
    streamingRef.current = true;
    setStreamStarting(false);
    setStreaming(true);
    setStreamError('');
    if (startingTimeoutRef.current) clearTimeout(startingTimeoutRef.current);
  };

  const startStream = () => {
    if (startingRef.current || streamingRef.current) return;
    rtc.reset(); // fresh WebRTC attempt per start
    setIntent();
    setStreamError('');
    suppressFramesUntilRef.current = 0;
    startingRef.current = true;
    setStreamStarting(true);
    sendRaw({ type: 'stream_start' });
    sendRaw({ type: 'rtc_trace', kind: 'screen', event: 'page-stream-start' });
    rtc.start(); // WebRTC first; JPEG only if this fails

    if (startingTimeoutRef.current) clearTimeout(startingTimeoutRef.current);
    startingTimeoutRef.current = setTimeout(() => {
      if (!startingRef.current) return;
      // Give up and release our claim, so a permission granted much later
      // doesn't leave the phone sharing to nobody.
      clearIntent();
      setOff();
      sendRaw({ type: 'stream_stop' });
      setStreamError('The phone did not start sharing. Check the phone for a screen-recording permission prompt, then try again.');
    }, START_TIMEOUT_MS);
  };

  const startStreamRef = useRef(null);
  startStreamRef.current = startStream;
  const rtcRef = useRef(rtc);
  rtcRef.current = rtc;

  // User pressed Stop (or Cancel while starting)
  const stopStream = () => {
    clearIntent();
    setOff();
    suppressFramesUntilRef.current = Date.now() + STOP_FRAME_SUPPRESS_MS;
    sendRaw({ type: 'stream_stop' });
  };

  // The phone or our socket went away. Keep the intent so the stream resumes
  // by itself when the phone is reachable again.
  const handleLinkLost = () => {
    setOff();
  };

  // Toggle stream
  const handleToggleStream = () => {
    if (streaming || streamStarting) {
      stopStream();
    } else {
      startStream();
    }
  };

  // Listen for stream status updates and frames from phone
  useEffect(() => {
    return addListener((msg) => {
      const mine = () => streamingRef.current || startingRef.current || hasIntent();
      switch (msg.type) {
        case 'phone_connected':
          sendRaw({ type: 'rtc_trace', kind: 'screen', event: 'page-phone-connected',
            detail: `intent=${hasIntent()} streaming=${streamingRef.current} starting=${startingRef.current}` });
          if (hasIntent()) startStream();
          break;
        case 'stream_started':
          if (mine()) {
            markStreaming();
            // The phone's capture is (back) up — make sure a call exists. It can
            // arrive before phone_connected after a reconnect, which would
            // otherwise leave us "streaming" with no WebRTC call at all.
            rtc.ensure();
          }
          break;
        case 'stream_stopped':
          if (!mine()) break;
          clearIntent();
          setOff();
          suppressFramesUntilRef.current = Date.now() + STOP_FRAME_SUPPRESS_MS;
          break;
        case 'stream_error':
          if (!mine()) break;
          clearIntent();
          setOff();
          setStreamError(STREAM_ERRORS[msg.reason] || `Screen sharing failed${msg.reason ? ` (${msg.reason})` : ''}.`);
          break;
        case 'phone_disconnected':
        case '_ws_closed':
          sendRaw({ type: 'rtc_trace', kind: 'screen', event: 'page-link-lost', detail: msg.type });
          handleLinkLost();
          break;
        case 'device_offline':
          if (!msg.deviceId || msg.deviceId === selectedDeviceId) handleLinkLost();
          break;
        case 'rtc_unsupported':
          if ((msg.kind || 'screen') === 'screen' && mine()) {
            showNotice('This phone app version cannot stream video. Install the latest app from /phone-remote.apk');
          }
          break;
        case 'screenshot_error':
          clearTimeout(screenshotTimeoutRef.current);
          setTakingScreenshot(false);
          showNotice(`Screenshot failed${msg.reason ? `: ${msg.reason}` : ''}`);
          break;
        case 'binary_frame': {
          if (msg.typeByte === 0x03) {
            const url = URL.createObjectURL(msg.blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `screenshot_${Date.now()}.jpg`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            clearTimeout(screenshotTimeoutRef.current);
            setTakingScreenshot(false);
            return;
          }

          if (msg.typeByte !== 0x01) return; // Only process screen frames
          if (!streamingRef.current && !startingRef.current) return;
          if (Date.now() < suppressFramesUntilRef.current) return;
          // WebRTC first: hold JPEG back while video is connecting or flowing;
          // it is shown only when WebRTC failed or stalled.
          if (!rtc.acceptJpeg()) return;
          if (!streamingRef.current) markStreaming();
          rtc.showJpeg();

          latestBlobRef.current = msg.blob;
          drawLatestFrame();
          break;
        }
        default:
          break;
      }
    });
  }, [addListener, sendRaw, selectedDeviceId]);

  // Resume on mount / phone reconnect if this tab was streaming this device
  useEffect(() => {
    if (phoneOnline && hasIntent()) startStream();
  }, [phoneOnline]);

  // Watchdog: the tab wants the stream, the phone is online, yet nothing is
  // streaming or starting (a reconnect event was missed or arrived in an
  // order we didn't expect) → start it again. Never stalls silently.
  const phoneOnlineRef = useRef(phoneOnline);
  phoneOnlineRef.current = phoneOnline;
  useEffect(() => {
    let idleSince = 0;
    const t = setInterval(() => {
      const notStarted = !streamingRef.current && !startingRef.current;
      const noCall = streamingRef.current && !rtcRef.current.hasPeer();
      const idle = phoneOnlineRef.current && hasIntent() && (notStarted || noCall);
      if (!idle) { idleSince = 0; return; }
      if (!idleSince) { idleSince = Date.now(); return; }
      if (Date.now() - idleSince >= 4000) {
        idleSince = 0;
        sendRaw({ type: 'rtc_trace', kind: 'screen', event: 'page-watchdog-restart', detail: notStarted ? 'not-started' : 'no-call' });
        if (notStarted) startStreamRef.current?.();
        else rtcRef.current.ensure();
      }
    }, 1000);
    return () => clearInterval(t);
  }, [selectedDeviceId]);

  // Leaving the page (route change or device switch) releases the stream.
  // A refresh never runs this, so the intent survives it.
  useEffect(() => {
    return () => {
      if (startingTimeoutRef.current) clearTimeout(startingTimeoutRef.current);
      clearTimeout(screenshotTimeoutRef.current);
      clearTimeout(noticeTimeoutRef.current);
      latestBlobRef.current = null;
      if (streamingRef.current || startingRef.current) {
        streamingRef.current = false;
        startingRef.current = false;
        clearIntent();
        sendRaw({ type: 'stream_stop' });
      }
    };
  }, []);

  // Touch gesture calculations (normalized 0.0 - 1.0 of the PHONE screen).
  // The canvas uses object-fit: contain, so the frame is letterboxed inside
  // the element box — map against the drawn image, not the element.
  const getNormalizedPos = (e) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const cw = canvas.width || 1;
    const ch = canvas.height || 1;
    const scale = Math.min(rect.width / cw, rect.height / ch) || 1;
    const drawnW = cw * scale;
    const drawnH = ch * scale;
    const left = rect.left + (rect.width - drawnW) / 2;
    const top = rect.top + (rect.height - drawnH) / 2;
    const x = Math.max(0, Math.min(1, (e.clientX - left) / drawnW));
    const y = Math.max(0, Math.min(1, (e.clientY - top) / drawnH));
    return { x, y };
  };

  const handlePointerDown = (e) => {
    // CRITICAL: Prevent touch actions if streaming is false
    if (!streaming) {
      pointerStartRef.current = null;
      return;
    }
    e.preventDefault();
    try {
      e.target.setPointerCapture?.(e.pointerId);
    } catch (_) {}
    const { x, y } = getNormalizedPos(e);
    pointerStartRef.current = { x, y, time: Date.now() };
  };

  const handlePointerUp = (e) => {
    // CRITICAL: Prevent touch actions if streaming is false
    if (!streaming || !pointerStartRef.current) {
      pointerStartRef.current = null;
      return;
    }
    e.preventDefault();
    const start = pointerStartRef.current;
    const end = getNormalizedPos(e);
    const duration = Date.now() - start.time;
    pointerStartRef.current = null;

    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const dist = Math.hypot(dx, dy);

    if (dist < 0.03) {
      if (duration > 500) {
        // A zero-distance swipe held for the press duration is a long-press.
        sendControl('swipe', {
          x1: start.x,
          y1: start.y,
          x2: start.x,
          y2: start.y,
          ms: Math.max(600, Math.min(3000, duration)),
        });
      } else {
        sendControl('tap', { x: start.x, y: start.y });
      }
    } else {
      sendControl('swipe', {
        x1: start.x,
        y1: start.y,
        x2: end.x,
        y2: end.y,
        ms: Math.max(100, Math.min(1000, duration)),
      });
    }
  };

  const handlePointerCancel = () => {
    pointerStartRef.current = null;
  };

  const handleWheel = (e) => {
    if (!streaming) return;
    e.preventDefault();
    const { x, y } = getNormalizedPos(e);
    sendControl('scroll', { x, y, dx: e.deltaX / 1080, dy: e.deltaY / 1920 });
  };

  // Keyboard navigation & hardware buttons
  const handleKeyPress = (key) => {
    switch (key) {
      case 'back':
        sendControl('back');
        break;
      case 'home':
        sendControl('home');
        break;
      case 'recents':
        sendControl('recents');
        break;
      case 'lock':
      case 'power':
        sendControl('keyevent', { keycode: 'KEYCODE_POWER' });
        break;
      case 'volume_up':
      case 'vol_up':
        sendControl('keyevent', { keycode: 'KEYCODE_VOLUME_UP' });
        break;
      case 'volume_down':
      case 'vol_down':
        sendControl('keyevent', { keycode: 'KEYCODE_VOLUME_DOWN' });
        break;
      case 'enter':
        sendControl('keyevent', { keycode: 'KEYCODE_ENTER' });
        break;
      case 'delete':
      case 'backspace':
        sendControl('keyevent', { keycode: 'KEYCODE_DEL' });
        break;
      default:
        break;
    }
  };

  // Directional Swipe / D-Pad Navigation
  const handleSwipe = (direction) => {
    switch (direction) {
      case 'left':
        sendControl('swipe', { x1: 0.8, y1: 0.5, x2: 0.2, y2: 0.5, ms: 300 });
        break;
      case 'right':
        sendControl('swipe', { x1: 0.2, y1: 0.5, x2: 0.8, y2: 0.5, ms: 300 });
        break;
      case 'up':
        sendControl('swipe', { x1: 0.5, y1: 0.7, x2: 0.5, y2: 0.3, ms: 300 });
        break;
      case 'down':
        sendControl('swipe', { x1: 0.5, y1: 0.3, x2: 0.5, y2: 0.7, ms: 300 });
        break;
      default:
        break;
    }
  };

  const handleCenterTap = () => {
    sendControl('tap', { x: 0.5, y: 0.5 });
  };

  // Physical Keyboard Listeners (Arrow navigation + Escape/Enter)
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
      ) {
        return;
      }
      if (!streaming) return;

      switch (e.key) {
        case 'ArrowUp':
          e.preventDefault();
          handleSwipe('up');
          break;
        case 'ArrowDown':
          e.preventDefault();
          handleSwipe('down');
          break;
        case 'ArrowLeft':
          e.preventDefault();
          handleSwipe('left');
          break;
        case 'ArrowRight':
          e.preventDefault();
          handleSwipe('right');
          break;
        case 'Escape':
          e.preventDefault();
          sendControl('back');
          break;
        case 'Enter':
          e.preventDefault();
          sendControl('keyevent', { keycode: 'KEYCODE_ENTER' });
          break;
        default:
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [streaming, sendControl]);

  // Type Text Handler
  const handleSendText = (e) => {
    e.preventDefault();
    if (!typeText) return;
    const action = usePaste ? 'paste' : 'text';
    sendControl(action, { value: typeText });

    if (pressSubmit) {
      setTimeout(() => {
        sendControl('keyevent', { keycode: 'KEYCODE_ENTER' });
      }, 150);
    }
    setTypeText('');
  };

  const handleScreenshot = () => {
    if (!sendRaw({ type: 'screenshot' })) return;
    setTakingScreenshot(true);
    clearTimeout(screenshotTimeoutRef.current);
    screenshotTimeoutRef.current = setTimeout(() => {
      setTakingScreenshot(false);
      showNotice('The phone did not send the screenshot. Try again.');
    }, 15000);
  };

  const handleRingPhone = () => {
    sendRaw({ type: 'ring' });
  };

  const handleFlash = (count) => {
    sendRaw({ type: 'flash', count });
  };

  if (!selectedDeviceId) return <NoPhone />;

  const linkDown = wsStatus !== 'connected';
  const resuming = hasIntent() && !streaming;
  let overlayTitle;
  let overlayText;
  if (linkDown) {
    overlayTitle = 'Connection lost';
    overlayText = resuming ? 'Reconnecting. The picture comes back by itself.' : 'Reconnecting…';
  } else if (!phoneOnline) {
    overlayTitle = resuming ? 'Waiting for the phone' : 'The phone is offline';
    overlayText = resuming ? 'The picture comes back by itself.' : 'Open the app on the phone to connect it.';
  } else if (streamStarting) {
    overlayTitle = 'Starting…';
    overlayText = 'If the phone asks for permission, allow it.';
  } else {
    overlayTitle = 'Ready';
    overlayText = 'See this phone’s screen and control it with your mouse and keyboard.';
  }
  const controlsDisabled = !phoneOnline || linkDown;

  // A control: its icon, name and what it does.
  const key = (Icon, label, onClick, { title = label, cls = '', disabled = false } = {}) => (
    <button className={`btn ${cls}`} title={title} aria-label={title} disabled={controlsDisabled || disabled} onClick={onClick}>
      <Icon size={17} />{label && <span>{label}</span>}
    </button>
  );

  return (
    <div className="mirror">
      <div className="stage">
        <div className={`screen ${frameSize.w > frameSize.h ? 'landscape' : ''}`} style={{ '--ar': frameSize.w / frameSize.h }}>
          <canvas
            ref={canvasRef}
            className={streaming ? 'live' : ''}
            onPointerDown={handlePointerDown}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            onWheel={handleWheel}
          />
          <video ref={videoRef} autoPlay playsInline muted style={{ opacity: streaming && rtc.videoActive ? 1 : 0 }} />

          {!streaming && (
            <div className="cover">
              <Empty
                title={overlayTitle}
                action={
                  <button
                    className={`btn ${streamStarting ? '' : 'primary'}`}
                    onClick={handleToggleStream}
                    disabled={!streamStarting && controlsDisabled}
                  >
                    {streamStarting ? <Loader2 size={15} className="spin" /> : <Play size={14} fill="currentColor" />}
                    {streamStarting ? 'Cancel' : 'Start'}
                  </button>
                }
              >
                {overlayText}
                {streamError && <span className="bad" role="alert"><br />{streamError}</span>}
              </Empty>
            </div>
          )}

          {notice ? <div className="tag" role="status">{notice}</div>
            : streaming && !rtc.videoActive && <div className="tag"><Loader2 size={14} className="spin" /> Connecting video…</div>}
        </div>
      </div>

      <aside className="controls" aria-label="Phone controls">
        {(streaming || streamStarting) && (
          <button className="btn danger" onClick={handleToggleStream}>
            <Square size={13} fill="currentColor" /> {streaming ? 'Stop' : 'Cancel'}
          </button>
        )}

        <section>
          <h2>Buttons</h2>
          <div className="grid3">
            {key(ArrowLeft, 'Back', () => handleKeyPress('back'), { cls: 'tall' })}
            {key(Home, 'Home', () => handleKeyPress('home'), { cls: 'tall' })}
            {key(Layers, 'Recents', () => handleKeyPress('recents'), { cls: 'tall' })}
            {key(Volume1, 'Volume −', () => handleKeyPress('volume_down'), { cls: 'tall', title: 'Volume down' })}
            {key(Volume2, 'Volume +', () => handleKeyPress('volume_up'), { cls: 'tall', title: 'Volume up' })}
            {key(Power, 'Power', () => handleKeyPress('lock'), { cls: 'tall', title: 'Lock or wake the screen' })}
          </div>
        </section>

        <section>
          <h2>Swipe</h2>
          <div className="grid3">
            {key(ChevronUp, '', () => handleSwipe('up'), { title: 'Swipe up (arrow key)', cls: 'mid' })}
            <span />
            {key(ChevronLeft, '', () => handleSwipe('left'), { title: 'Swipe left (arrow key)' })}
            {key(CircleDot, '', handleCenterTap, { title: 'Tap the middle of the screen' })}
            {key(ChevronRight, '', () => handleSwipe('right'), { title: 'Swipe right (arrow key)' })}
            {key(ChevronDown, '', () => handleSwipe('down'), { title: 'Swipe down (arrow key)', cls: 'mid' })}
          </div>
        </section>

        <section>
          <h2>Type on the phone</h2>
          <form className="typing" onSubmit={handleSendText}>
            <div>
              <input
                className="input"
                type="text"
                aria-label="Text to type on the phone"
                placeholder="Tap a field there first"
                value={typeText}
                onChange={(e) => setTypeText(e.target.value)}
                disabled={controlsDisabled}
              />
              <button className="btn icon" title="Send" aria-label="Send" disabled={controlsDisabled || !typeText}><SendHorizontal size={16} /></button>
            </div>
            <label className="check"><input type="checkbox" checked={pressSubmit} onChange={(e) => setPressSubmit(e.target.checked)} /> Press Enter after</label>
            <label className="check"><input type="checkbox" checked={usePaste} onChange={(e) => setUsePaste(e.target.checked)} /> Paste instead of typing</label>
          </form>
        </section>

        <section>
          <h2>Tools</h2>
          <div className="grid2">
            {key(takingScreenshot ? Loader2 : Camera, takingScreenshot ? 'Saving…' : 'Screenshot', handleScreenshot, { cls: 'left', disabled: takingScreenshot })}
            {key(Bell, 'Ring', handleRingPhone, { cls: 'left' })}
          </div>
          <div className="seg">
            <span><Zap size={17} /> Flash</span>
            {[2, 3, 4].map((n) => (
              <button key={n} className="btn" disabled={controlsDisabled} aria-label={`Flash ${n} times`} onClick={() => handleFlash(n)}>{n}×</button>
            ))}
          </div>
        </section>
      </aside>
    </div>
  );
}
