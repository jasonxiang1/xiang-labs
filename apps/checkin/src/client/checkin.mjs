const MAX_AGE = 30000;
const stopStream = stream => stream?.getTracks().forEach(track => track.stop());

export function mountCheckin(doc = document, win = window) {
  const q = selector => doc.querySelector(selector);
  const pane = q('#camera-panel'), video = q('#camera'), snap = q('#snap-button');
  if (!pane || !video || !snap) return;
  const actions = q('#event-actions'), cancelButton = q('#cancel-button'), retry = q('#retry-location');
  const notice = q('#camera-notice'), status = q('#status'), statusText = q('#status-text');
  const result = q('#result');
  const showStatus = (text, state = 'ready') => { status.dataset.state = state; statusText.textContent = text; };
  let current = null;
  let statusGeneration = 0;
  const refresh = q('#refresh-event');
  const savedID = () => { try { return win.sessionStorage.getItem('checkin-event'); } catch { return null; } };
  const rememberID = id => { try { win.sessionStorage.setItem('checkin-event', id); } catch {} };
  const deliveryText = state => ({
    queued: 'Saved. Waiting to send to OpenClaw.',
    retrying: 'Saved. Delivery is delayed; the server will retry automatically.',
    accepted: 'OpenClaw accepted this event for processing. Attendance processing and WhatsApp delivery are not yet confirmed here.',
    blocked: 'Saved. OpenClaw rejected delivery; the server configuration needs attention.',
    disabled: 'Saved on this server. OpenClaw forwarding is not configured.',
  }[state] || 'Saved. Delivery status is unavailable.');

  async function checkDelivery(id, generation = ++statusGeneration, poll = 0) {
    if (generation !== statusGeneration || current) return;
    refresh.hidden = false;
    refresh.dataset.eventId = id;
    try {
      const response = await win.fetch(`/api/checkin/events/${encodeURIComponent(id)}`, { cache: 'no-store' });
      if (generation !== statusGeneration || current) return;
      if (!response.ok) {
        showStatus(response.status === 404 ? 'This submission is not available in this login session. Check with the operator before repeating an uncertain submission.' : 'Could not check submission status. Try again here.', 'error');
        return;
      }
      const data = await response.json();
      if (generation !== statusGeneration || current) return;
      q('#result-delivery').textContent = deliveryText(data.deliveryStatus);
      if (result.hidden) showStatus(deliveryText(data.deliveryStatus), 'ready');
      if (['queued', 'retrying'].includes(data.deliveryStatus) && poll < 30) {
        win.setTimeout(() => void checkDelivery(id, generation, poll + 1), 2000);
      }
    } catch { if (generation === statusGeneration && !current) showStatus('Could not check submission status. Try again here.', 'error'); }
  }
  refresh.addEventListener('click', () => { if (refresh.dataset.eventId) void checkDelivery(refresh.dataset.eventId); });
  if (savedID()) void checkDelivery(savedID());
  const live = attempt => current === attempt;

  function clearAttempt(message, state = 'ready') {
    const attempt = current;
    current = null;
    if (attempt) {
      attempt.abortLocation?.();
      attempt.abortUpload?.abort();
      stopStream(attempt.stream);
      attempt.photo = null;
    }
    video.srcObject = null;
    video.hidden = false;
    pane.hidden = true;
    retry.hidden = true;
    actions.hidden = false;
    snap.disabled = true;
    snap.hidden = false;
    cancelButton.disabled = false;
    if (message) showStatus(message, state);
  }

  function locate(attempt) {
    attempt.abortLocation?.();
    const promise = new Promise(resolve => {
      let finished = false;
      const finish = value => {
        if (finished) return;
        finished = true;
        win.clearTimeout(timer);
        resolve(value);
      };
      const timer = win.setTimeout(() => finish({ error: 'Location timed out. Try again here, or check your browser location permission.' }), 15000);
      attempt.abortLocation = () => finish({ cancelled: true });
      try {
        win.navigator.geolocation.getCurrentPosition(position => {
          const { latitude, longitude, accuracy } = position.coords;
          if (![latitude, longitude, accuracy, position.timestamp].every(Number.isFinite) ||
              Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || accuracy <= 0 ||
              Date.now() - position.timestamp > MAX_AGE || position.timestamp - Date.now() > 60000) {
            finish({ error: 'A fresh location was not available. Please retry location.' });
          } else finish({ position });
        }, error => finish({ error: error.code === 1
          ? 'Location permission is blocked. Allow location for this website in your browser settings, then retry here.'
          : error.code === 3 ? 'Location timed out. Please retry here.' : 'Your device could not find a location. Please retry here.'
        }), { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
      } catch { finish({ error: 'Location is unavailable. Check this website’s location permission and retry.' }); }
    });
    attempt.locationPromise = promise;
    promise.then(value => {
      if (!live(attempt) || attempt.locationPromise !== promise || value.cancelled) return;
      attempt.location = value.position || null;
      attempt.locationError = value.error || null;
      if (!attempt.photo) {
        notice.textContent = value.position ? 'Location ready. Snap your photo to check in.' : value.error;
        retry.hidden = !value.error;
      }
    });
    return promise;
  }

  async function begin(eventType) {
    statusGeneration++;
    refresh.hidden = true;
    clearAttempt();
    result.hidden = true;
    if (!win.isSecureContext) return showStatus('Camera and location need HTTPS, or localhost on this computer.', 'error');
    if (!win.navigator.mediaDevices?.getUserMedia) return showStatus('This browser cannot open the camera. Use an up-to-date Safari or Chrome browser.', 'error');
    if (!win.navigator.geolocation) return showStatus('This browser cannot request location. Use an up-to-date Safari or Chrome browser.', 'error');
    const attempt = { eventType, eventId: win.crypto.randomUUID(), photo: null, location: null, stream: null, submitting: false };
    current = attempt;
    actions.hidden = true;
    pane.hidden = false;
    pane.scrollIntoView({ block: 'start' });
    notice.textContent = 'Allow camera and location when your browser asks.';
    showStatus('Opening camera…', 'busy');
    let timeout;
    try {
      const opening = win.navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } }).then(stream => {
        if (!live(attempt) || attempt.cameraExpired) { stopStream(stream); return null; }
        return stream;
      });
      const stream = await Promise.race([opening, new Promise((_, reject) => {
        timeout = win.setTimeout(() => { attempt.cameraExpired = true; reject({ name: 'CameraTimeout' }); }, 30000);
      })]);
      win.clearTimeout(timeout);
      if (!live(attempt) || !stream) return;
      attempt.stream = stream;
      video.srcObject = stream;
      locate(attempt);
      await video.play();
      if (!live(attempt)) return;
      snap.disabled = false;
      showStatus('Camera ready. Snap your photo.', 'ready');
    } catch (error) {
      win.clearTimeout(timeout);
      if (!live(attempt)) return;
      const message = error.name === 'NotAllowedError' || error.name === 'SecurityError'
        ? 'Camera permission is blocked. Allow camera access for this website, then try again.'
        : error.name === 'NotFoundError' ? 'No camera was found. Connect or enable a camera and try again.'
        : error.name === 'CameraTimeout' ? 'Camera permission is still pending. Respond to the browser prompt and try again.'
        : 'The camera could not start. Close other apps using it and try again.';
      clearAttempt(message, 'error');
    }
  }

  async function submit(attempt, retryLocation = false) {
    if (!live(attempt) || attempt.submitting || !attempt.photo) return;
    if (Date.now() - Date.parse(attempt.capturedAt) > 90000) {
      clearAttempt('This photo is too old to pair with a fresh location. Please take another photo.', 'error');
      return;
    }
    attempt.submitting = true;
    retry.hidden = true;
    showStatus('Finding your current location…', 'busy');
    let located = retryLocation ? await locate(attempt) : await attempt.locationPromise;
    if (!live(attempt)) return;
    if (located.position && (Math.abs(Date.parse(attempt.capturedAt) - located.position.timestamp) > MAX_AGE || Date.now() - located.position.timestamp > MAX_AGE)) {
      located = await locate(attempt);
    }
    if (!live(attempt)) return;
    if (!located.position || Math.abs(Date.parse(attempt.capturedAt) - located.position.timestamp) > MAX_AGE) {
      attempt.submitting = false;
      retry.hidden = false;
      const message = located.error || 'Location is too far apart from the photo time. Cancel and take a new photo.';
      notice.textContent = message;
      showStatus(message, 'error');
      return;
    }
    const position = located.position;
    const metadata = {
      capturedAt: attempt.capturedAt, latitude: position.coords.latitude, longitude: position.coords.longitude,
      accuracyMeters: position.coords.accuracy, locationTimestamp: new Date(position.timestamp).toISOString(),
    };
    const body = new FormData();
    body.append('eventType', attempt.eventType);
    body.append('photo', attempt.photo, 'capture.jpg');
    body.append('metadata', JSON.stringify(metadata));
    attempt.abortUpload = new AbortController();
    const timeout = win.setTimeout(() => attempt.abortUpload.abort(), 60000);
    showStatus('Validating photo and location…', 'busy');
    rememberID(attempt.eventId);
    try {
      let response;
      // Reuse the exact ID, metadata and photo if the server response is lost.
      for (let tries = 0; tries < 3; tries++) {
        try {
          response = await win.fetch('/api/checkin', {
            method: 'POST', headers: { 'Idempotency-Key': attempt.eventId }, body, signal: attempt.abortUpload.signal,
          });
          if (response.status < 500 || tries === 2) break;
          await response.body?.cancel();
        } catch (error) {
          if (tries === 2 || attempt.abortUpload.signal.aborted) throw error;
        }
        await new Promise(resolve => win.setTimeout(resolve, 1000));
        if (!live(attempt)) return;
      }
      if (!live(attempt)) return;
      let data;
      try { data = await response.json(); }
      catch { throw new Error(response.status === 413 ? 'The captured photo is too large. Please take another photo.' : 'The server could not process this capture. Please try again.'); }
      if (!response.ok) {
        if (response.status === 401) {
          clearAttempt('Your session expired. Reload this page to sign in again.', 'error');
          actions.hidden = true;
          q('#reload-login').hidden = false;
          return;
        }
        throw new Error(data.error?.message || 'Could not validate this capture. Please try again.');
      }
      q('#result-action').textContent = data.eventType === 'check_in' ? 'Check in' : 'Check out';
      q('#result-time').textContent = `Captured ${new Date(data.capturedAt).toLocaleString()}`;
      q('#result-accuracy').textContent = `Device-reported accuracy: approximately ${Math.ceil(data.accuracyMeters)} meters.`;
      q('#result-event').textContent = `Submission: ${data.eventId}`;
      q('#result-delivery').textContent = deliveryText(data.deliveryStatus);
      clearAttempt('Check-in saved. Photo and location validated.', 'success');
      result.hidden = false;
      result.scrollIntoView({ block: 'nearest' });
      void checkDelivery(data.eventId);
    } catch (error) {
      if (live(attempt)) {
        clearAttempt(error.name === 'AbortError' ? 'The response timed out. Check submission status before taking another photo.' : error.message, 'error');
        refresh.dataset.eventId = attempt.eventId;
        refresh.hidden = false;
      }
    } finally { win.clearTimeout(timeout); }
  }

  async function capture() {
    const attempt = current;
    if (!attempt || attempt.photo || snap.disabled) return;
    snap.disabled = true;
    retry.hidden = true;
    notice.textContent = 'Capturing photo…';
    showStatus('Capturing photo…', 'busy');
    try {
      if (!video.videoWidth || !video.videoHeight) throw new Error('The camera is not ready. Please try again.');
      const scale = Math.min(1, 1920 / Math.max(video.videoWidth, video.videoHeight));
      const canvas = doc.createElement('canvas');
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      attempt.capturedAt = new Date().toISOString();
      const photo = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
      canvas.width = canvas.height = 0;
      if (!live(attempt)) return;
      if (!photo || photo.type !== 'image/jpeg' || !photo.size || photo.size > 20 * 1024 * 1024) throw new Error('Could not capture the photo. Please try again.');
      attempt.photo = photo;
      stopStream(attempt.stream);
      attempt.stream = null;
      video.srcObject = null;
      video.hidden = true;
      snap.hidden = true;
      notice.textContent = 'Photo captured. Confirming your current location…';
      await submit(attempt);
    } catch (error) { if (live(attempt)) clearAttempt(error.message || 'Could not capture a photo. Please try again.', 'error'); }
  }

  doc.querySelectorAll('.capture-button').forEach(button => button.addEventListener('click', () => begin(button.dataset.event)));
  snap.addEventListener('click', capture);
  cancelButton.addEventListener('click', () => clearAttempt('Cancelled. Ready when you are.'));
  retry.addEventListener('click', () => {
    const attempt = current;
    if (!attempt) return;
    retry.hidden = true;
    notice.textContent = 'Finding your current location…';
    if (attempt.photo) void submit(attempt, true);
    else locate(attempt);
  });
  doc.addEventListener('visibilitychange', () => { if (doc.hidden && current) clearAttempt('Capture cancelled while the page was away. Ready to try again.'); });
  win.addEventListener('pagehide', () => clearAttempt());
  q('#logout-button')?.addEventListener('click', () => clearAttempt());
}
