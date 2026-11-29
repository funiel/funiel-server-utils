// live.funiel.com player (see index.html). Kept out of the page so the Content-Security-Policy
// can forbid inline scripts.
const $ = (id) => document.getElementById(id)
const params = new URLSearchParams(location.search)
const video = $('video')
const stage = $('stage')
const PASSWORD_KEY = 'live-password'
const VOLUME_KEY = 'live-volume'

const store = {
  get: (k) => { try { return localStorage.getItem(k) } catch { return null } },
  set: (k, v) => { try { localStorage.setItem(k, v) } catch {} },
  del: (k) => { try { localStorage.removeItem(k) } catch {} },
}

let password = null
let pc = null
let session = null  // the WHEP session's URL, deleted when we hang up
let retryTimer = null

const setState = (state) => { document.body.dataset.state = state }
const state = () => document.body.dataset.state

// ---- password ----
function start() {
  const fromHash = decodeURIComponent(location.hash.slice(1))
  if (fromHash) {
    store.set(PASSWORD_KEY, fromHash)
    history.replaceState(null, '', location.pathname + location.search)  // keep it out of the address bar
  }
  password = fromHash || store.get(PASSWORD_KEY)
  if (password) connect()
  else askForPassword(false)
}

function askForPassword(wrong) {
  stop()
  store.del(PASSWORD_KEY)
  setState('login')
  $('password').value = ''
  $('password').setAttribute('aria-invalid', wrong)
  $('loginError').textContent = wrong ? 'That password didn’t work.' : ''
  $('password').focus()
}

$('loginForm').onsubmit = (e) => {
  e.preventDefault()
  const value = $('password').value.trim()
  if (!value) return
  password = value
  store.set(PASSWORD_KEY, value)
  connect()
}

document.querySelectorAll('[data-action="change-password"]').forEach((b) => { b.onclick = () => askForPassword(false) })

const auth = () => ({ Authorization: `Bearer viewer:${password}` })

// ---- playback (WHEP) ----
function stop() {
  clearTimeout(retryTimer)
  if (pc) { pc.close(); pc = null }
  if (session) { fetch(session, { method: 'DELETE', headers: auth(), keepalive: true }).catch(() => {}); session = null }
}

// Try again later, showing `screen` meanwhile. The next attempt keeps that screen up instead of
// flashing the spinner, so an offline page just quietly turns into the stream.
function retryLater(screen, ms) {
  stop()
  setState(screen)
  retryTimer = setTimeout(connect, ms)
}

async function connect() {
  stop()
  if (!['offline', 'unsupported'].includes(state())) setState('connecting')

  pc = new RTCPeerConnection()
  const thisPc = pc
  // ?noaudio: video only, so the browser has no audio to hold video back for (lip sync).
  if (!params.has('noaudio')) pc.addTransceiver('audio', { direction: 'recvonly' })
  pc.addTransceiver('video', { direction: 'recvonly' })
  // Ask for the smallest playback buffer WebRTC will allow (it still grows on a jittery
  // connection). Chromium-only for now; other browsers ignore it.
  for (const receiver of pc.getReceivers()) {
    if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0
    else if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = 0
  }
  pc.ontrack = (e) => { video.srcObject = e.streams[0] }
  pc.oniceconnectionstatechange = () => {
    if (pc !== thisPc) return
    const ice = pc.iceConnectionState
    if (ice === 'connected' || ice === 'completed') {
      setState('live')
      video.play().catch(() => {})
      wake()
    } else if (ice === 'failed' || ice === 'disconnected' || ice === 'closed') {
      retryLater('offline', 3000)
    }
  }

  try {
    await pc.setLocalDescription(await pc.createOffer())
    const res = await fetch('/stream/whep', {
      method: 'POST',
      body: pc.localDescription.sdp,
      headers: { ...auth(), 'Content-Type': 'application/sdp' },
    })
    if (pc !== thisPc) return
    if (res.status === 401 || res.status === 403) return askForPassword(true)
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      // 400 "codecs not supported by client": live, but nothing this browser can decode.
      if (res.status === 400 && body.includes('codecs')) return retryLater('unsupported', 10000)
      return retryLater('offline', 3000)  // 404: nobody is streaming
    }
    const location_ = res.headers.get('Location')
    if (location_) session = new URL(location_, location.href)
    await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() })
  } catch {
    if (pc === thisPc) retryLater('offline', 3000)
  }
}

// ---- controls ----
const playBtn = $('playBtn'), muteBtn = $('muteBtn'), fsBtn = $('fsBtn'), pipBtn = $('pipBtn'), volume = $('volume')

function togglePlay() { video.paused ? video.play().catch(() => {}) : video.pause() }
function toggleMute() {
  if (video.muted || video.volume === 0) {
    video.muted = false
    if (video.volume === 0) video.volume = 1
  } else {
    video.muted = true
  }
}

const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement
function toggleFullscreen() {
  if (fullscreenElement()) (document.exitFullscreen || document.webkitExitFullscreen).call(document)
  else if (stage.requestFullscreen) stage.requestFullscreen().catch(() => {})
  else if (stage.webkitRequestFullscreen) stage.webkitRequestFullscreen()
  else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen()  // iPhone: video only
}

function syncControls() {
  playBtn.dataset.paused = video.paused
  const silent = video.muted || video.volume === 0
  muteBtn.dataset.muted = silent
  volume.value = silent ? 0 : video.volume
  volume.style.setProperty('--fill', `${volume.value * 100}%`)
  $('unmute').hidden = !video.muted
  fsBtn.dataset.fs = !!fullscreenElement()
  if (video.paused) wake()
}

playBtn.onclick = togglePlay
muteBtn.onclick = toggleMute
fsBtn.onclick = toggleFullscreen
volume.oninput = () => {
  video.volume = Number(volume.value)
  video.muted = video.volume === 0
  store.set(VOLUME_KEY, video.volume)
}
$('unmute').onclick = (e) => {
  e.stopPropagation()  // don't let the tap also count as a tap on the video
  video.muted = false
  if (video.volume === 0) video.volume = 1
  video.play().catch(() => {})
}

if (document.pictureInPictureEnabled) {
  pipBtn.hidden = false
  pipBtn.onclick = () => {
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {})
    else video.requestPictureInPicture().catch(() => {})
  }
}

for (const ev of ['play', 'pause', 'volumechange']) video.addEventListener(ev, syncControls)
document.addEventListener('fullscreenchange', syncControls)
document.addEventListener('webkitfullscreenchange', syncControls)

const savedVolume = Number(store.get(VOLUME_KEY))
if (store.get(VOLUME_KEY) !== null && savedVolume >= 0 && savedVolume <= 1) video.volume = savedVolume

// ---- auto-hide: controls fade out after a moment of no activity, unless paused or in use ----
let hideTimer = null
let overControls = false
function wake() {
  stage.classList.add('awake')
  clearTimeout(hideTimer)
  hideTimer = setTimeout(() => {
    if (!video.paused && !overControls) stage.classList.remove('awake')
  }, 2500)
}
for (const el of document.querySelectorAll('.chrome')) {
  el.addEventListener('pointerenter', () => { overControls = true })
  el.addEventListener('pointerleave', () => { overControls = false; wake() })
}
stage.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') wake() })

// Mouse: click plays/pauses, double-click toggles fullscreen. Touch: tap shows/hides controls.
let lastPointer = 'mouse'
stage.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType })
stage.addEventListener('click', (e) => {
  if (state() !== 'live' || e.target.closest('.controls, #unmute')) return
  if (lastPointer === 'mouse') { togglePlay(); wake() }
  else if (stage.classList.contains('awake') && !video.paused) stage.classList.remove('awake')
  else wake()
})
stage.addEventListener('dblclick', (e) => {
  if (state() === 'live' && lastPointer === 'mouse' && !e.target.closest('.controls')) toggleFullscreen()
})

document.addEventListener('keydown', (e) => {
  if (state() !== 'live' || e.target.matches('input:not([type="range"])') || e.metaKey || e.ctrlKey || e.altKey) return
  const key = e.key.toLowerCase()
  if (key === ' ' || key === 'k') { e.preventDefault(); togglePlay() }
  else if (key === 'm') toggleMute()
  else if (key === 'f') toggleFullscreen()
  else if (key === 'arrowup' || key === 'arrowdown') {
    e.preventDefault()
    video.volume = Math.min(1, Math.max(0, video.volume + (key === 'arrowup' ? .1 : -.1)))
    video.muted = video.volume === 0
    store.set(VOLUME_KEY, video.volume)
  } else return
  wake()
})

// ---- stats overlay (open with ?stats) ----
// Per-second averages from WebRTC getStats: how long frames wait in the jitter buffer,
// receive->decoded processing time, decode time, network RTT.
if (params.has('stats')) {
  const box = document.createElement('pre')
  box.style.cssText = 'position:fixed;top:56px;left:16px;z-index:20;margin:0;padding:8px 10px;' +
    'background:rgba(0,0,0,.7);color:#9f9;font:12px/1.4 ui-monospace,monospace;border-radius:6px;pointer-events:none'
  document.body.append(box)
  let prev = {}
  setInterval(async () => {
    if (!pc) return void (box.textContent = 'not connected')
    const stats = await pc.getStats()
    let v, a, pair
    stats.forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'video') v = s
      if (s.type === 'inbound-rtp' && s.kind === 'audio') a = s
      if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s
    })
    if (!v) return void (box.textContent = 'waiting for video')
    // Per-second delta of a cumulative counter; ms per item = delta(total seconds) / delta(count).
    const delta = (cur, old, key) => (cur?.[key] ?? 0) - (old?.[key] ?? 0)
    const msPer = (cur, old, key, countKey) => {
      const n = delta(cur, old, countKey)
      return cur && n ? delta(cur, old, key) / n * 1000 : NaN
    }
    const jitterVideo = msPer(v, prev.v, 'jitterBufferDelay', 'jitterBufferEmittedCount')
    const jitterAudio = msPer(a, prev.a, 'jitterBufferDelay', 'jitterBufferEmittedCount')
    const receiveToDecoded = msPer(v, prev.v, 'totalProcessingDelay', 'framesDecoded')
    const decode = msPer(v, prev.v, 'totalDecodeTime', 'framesDecoded')
    const ms = (x) => Number.isFinite(x) ? `${x.toFixed(0)} ms` : '-'
    box.textContent = [
      `video        ${v.frameWidth}x${v.frameHeight} @ ${v.framesPerSecond ?? '-'} fps, ${(delta(v, prev.v, 'bytesReceived') * 8 / 1e6).toFixed(1)} Mbit/s`,
      `network RTT  ${ms(pair?.currentRoundTripTime * 1000)}`,
      `jitter buf   ${ms(jitterVideo)} video, ${ms(jitterAudio)} audio`,
      `receive->dec ${ms(receiveToDecoded)} (includes jitter buf + decode)`,
      `decode       ${ms(decode)}`,
      `lost/dropped ${v.packetsLost ?? 0} pkts / ${v.framesDropped ?? 0} frames`,
    ].join('\n')
    prev = { v, a }
  }, 1000)
}

window.addEventListener('pagehide', stop)
syncControls()
start()
