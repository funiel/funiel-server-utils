// live.funiel.com player (see index.html). Kept out of the page so the Content-Security-Policy
// can forbid inline scripts.
const $ = (id) => document.getElementById(id)
const params = new URLSearchParams(location.search)
const video = $('video')
const stage = $('stage')
const SESSION_KEY = 'live-session'  // the last session watched, to prefill the form
const VOLUME_KEY = 'live-volume'
// Same rule as Caddy's routes (caddy/Caddyfile); OBS's server URL picks the name.
const SESSION_NAME = /^[A-Za-z0-9_-]{1,64}$/

const store = {
  get: (k) => { try { return localStorage.getItem(k) } catch { return null } },
  set: (k, v) => { try { localStorage.setItem(k, v) } catch {} },
  del: (k) => { try { localStorage.removeItem(k) } catch {} },
}
store.del('live-password')  // left over from the single password-protected stream

let session = null   // the session being watched, from the URL: live.funiel.com/<session>
let pc = null
let resource = null  // the WHEP session's URL, deleted when we hang up
let retryTimer = null

const setState = (state) => { document.body.dataset.state = state }
const state = () => document.body.dataset.state

// ---- session: the URL path says which one; without one, ask ----
function route() {
  stop()
  let name = ''
  try { name = decodeURIComponent(location.pathname.slice(1)) } catch {}
  if (!SESSION_NAME.test(name)) {
    session = null
    document.title = 'funiel live'
    return askForSession('')
  }
  session = name
  store.set(SESSION_KEY, name)
  document.title = `${name} · funiel live`
  for (const el of document.querySelectorAll('[data-session]')) el.textContent = name
  setState('connecting')
  connect()
}

function go(path) {
  history.pushState(null, '', path + location.search)  // keep ?stats / ?noaudio
  route()
}

function askForSession(error) {
  setState('login')
  const input = $('session')
  if (!input.value) input.value = store.get(SESSION_KEY) || ''
  input.setAttribute('aria-invalid', !!error)
  $('loginError').textContent = error
  input.focus()
  input.select()
}

$('loginForm').onsubmit = (e) => {
  e.preventDefault()
  const value = $('session').value.trim()
  if (!value) return
  if (!SESSION_NAME.test(value)) return askForSession('Only letters, numbers, - and _.')
  go(`/${value}`)
}

document.querySelectorAll('[data-action="change-session"]').forEach((b) => { b.onclick = () => go('/') })
window.addEventListener('popstate', route)

// ---- playback (WHEP) ----
// Hang up, and tell MediaMTX so it drops the session now instead of after its own timeout.
// keepalive only when the page is going away: Firefox doesn't send every keepalive DELETE.
function stop(leaving = false) {
  clearTimeout(retryTimer)
  if (pc) { pc.close(); pc = null }
  if (resource) { fetch(resource, { method: 'DELETE', keepalive: leaving }).catch(() => {}); resource = null }
}

// Try again later, showing `screen` meanwhile. The next attempt keeps that screen up instead of
// flashing the spinner, so an offline page just quietly turns into the stream.
function retryLater(screen, ms) {
  stop()
  setState(screen)
  retryTimer = setTimeout(connect, ms)
}

// Resolves once the browser has found its addresses, or after `ms` (STUN unreachable).
function gathered(pc, ms) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve()
    const done = () => { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', check); resolve() }
    const check = () => { if (pc.iceGatheringState === 'complete') done() }
    const timer = setTimeout(done, ms)
    pc.addEventListener('icegatheringstatechange', check)
  })
}

async function connect() {
  stop()
  if (!session) return
  if (!['offline', 'unsupported'].includes(state())) setState('connecting')

  // STUN gives the browser its public address. Without it, a browser that hides its local ones
  // (hardened Firefox: media.peerconnection.ice.no_host) has nothing to connect with at all.
  // Cloudflare's, since it already sees every visitor of this site.
  pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] })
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
    await gathered(pc, 1000)  // put that address in the offer (MediaMTX's answer is final)
    if (pc !== thisPc) return
    const res = await fetch(`/${session}/whep`, {
      method: 'POST',
      body: pc.localDescription.sdp,
      headers: { 'Content-Type': 'application/sdp' },
    })
    if (pc !== thisPc) return
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      // 400 "codecs not supported by client": live, but nothing this browser can decode.
      if (res.status === 400 && body.includes('codecs')) return retryLater('unsupported', 10000)
      return retryLater('offline', 3000)  // 404: nothing is streaming to this session
    }
    const location_ = res.headers.get('Location')
    if (location_) resource = new URL(location_, location.href)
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

window.addEventListener('pagehide', () => stop(true))
syncControls()
route()
