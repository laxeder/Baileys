#!/usr/bin/env node
/**
 * Call tester: one Baileys session on real WhatsApp, one page with the call controls and the test
 * matrix. Run `npx -p baileys-voip -p node-datachannel baileys-voip-tester` (or `node dist/tester/server.js` in this repo), then open
 * http://127.0.0.1:7480.
 *
 * The page talks to this server over one WebSocket: JSON for commands and state, binary for media
 * (the page's microphone and camera in, the other side's audio and video out).
 */
import makeWASocket, { DisconnectReason, makeCacheableSignalKeyStore, useMultiFileAuthState } from 'baileys';
import { createWriteStream, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { AudioResource, createAudioPlayer, createCallManager, createNodeDatachannelDialer, createVideoPlayer, createVideoResource, FRAME_SAMPLES, NalUnitType, nalType, SAMPLE_RATE, splitNalUnits, VideoStreamType } from '../index.js';
import { blockedBy, normalizeRow, parseCounterpart, record, rowTitle, stepsFor, stepVerdict, summarize } from './checklist.js';
const here = dirname(fileURLToPath(import.meta.url));
const arg = (name) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
};
if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('usage: baileys-voip-tester [--port 7480] [--data ~/.baileys-voip-tester]');
    process.exit(0);
}
const PORT = Number(arg('port') ?? 7480);
const DATA = arg('data') ?? join(homedir(), '.baileys-voip-tester');
const AUTH = join(DATA, 'auth');
const RESULTS = join(DATA, 'results.json');
mkdirSync(DATA, { recursive: true });
/** Binary message tags, first byte of each binary WebSocket frame. */
const TAG = { remoteAudio: 1, remoteVideo: 2, mic: 3, camera: 4 };
const LEVELS = ['trace', 'debug', 'info', 'warn', 'error'];
const logLevel = process.env.BAILEYS_LOG_LEVEL ?? 'trace';
const logFile = createWriteStream(join(DATA, 'baileys.log'), { flags: 'a' });
function fileLogger(bindings = {}) {
    const min = LEVELS.indexOf(logLevel);
    const write = (level) => (obj, msg) => {
        if (min < 0 || LEVELS.indexOf(level) < min)
            return;
        const fields = typeof obj === 'object' && obj !== null ? obj : { msg: obj };
        logFile.write(`${JSON.stringify({ time: new Date().toISOString(), level, ...bindings, ...fields, ...(msg ? { msg } : {}) }, (_k, v) => (typeof v === 'bigint' ? String(v) : v))}\n`);
    };
    return {
        level: logLevel,
        child: more => fileLogger({ ...bindings, ...more }),
        trace: write('trace'),
        debug: write('debug'),
        info: write('info'),
        warn: write('warn'),
        error: write('error')
    };
}
const logger = fileLogger();
let audioSource = { kind: 'tone', hz: 440 };
const micQueue = [];
let micPending = new Int16Array(0);
/** An endless audio resource whose frames come from the current source, so switching is instant. */
class LiveAudio extends AudioResource {
    phase = 0;
    constructor() {
        super(new Readable({ read() { } }), { metadata: undefined });
    }
    get ended() {
        return false;
    }
    get readable() {
        return true;
    }
    read() {
        const frame = new Int16Array(FRAME_SAMPLES);
        if (audioSource.kind === 'tone') {
            const step = (2 * Math.PI * audioSource.hz) / SAMPLE_RATE;
            for (let i = 0; i < frame.length; i++)
                frame[i] = Math.round(Math.sin(this.phase + i * step) * 0.3 * 32767);
            this.phase = (this.phase + frame.length * step) % (2 * Math.PI);
        }
        else if (audioSource.kind === 'mic') {
            const queued = micQueue.shift();
            if (queued)
                frame.set(queued);
        }
        this.playbackDuration += (FRAME_SAMPLES * 1000) / SAMPLE_RATE;
        return frame;
    }
}
function pushMic(pcm) {
    const joined = new Int16Array(micPending.length + pcm.length);
    joined.set(micPending);
    joined.set(pcm, micPending.length);
    let i = 0;
    for (; i + FRAME_SAMPLES <= joined.length; i += FRAME_SAMPLES)
        micQueue.push(joined.slice(i, i + FRAME_SAMPLES));
    micPending = joined.slice(i);
    while (micQueue.length > 10)
        micQueue.shift();
}
const audioPlayer = createAudioPlayer({ behaviors: { noSubscriber: 'play' } });
audioPlayer.play(new LiveAudio());
/** Video always comes from the page (camera, screen or a drawn test pattern), as H.264. */
const videoPlayer = createVideoPlayer();
let videoFormat = { width: 640, height: 480 };
let videoInput;
/** Encoded video waiting for the resource. It stops reading while nothing sends (a call still ringing, say). */
const VIDEO_INPUT_MAX = 256 * 1024;
/** Dropping the page's video until the input drains and a keyframe comes. */
let videoInputFull = false;
function startVideoInput() {
    videoInput?.destroy();
    const input = new Readable({ read() { } });
    videoInput = input;
    videoInputFull = false;
    videoPlayer.play(createVideoResource(input, { ...videoFormat, fps: 15, inputType: VideoStreamType.H264 }));
}
/**
 * Queues one access unit from the page. Past VIDEO_INPUT_MAX it drops frames instead of buffering
 * them (they would go out stale once the call sends again), and starts again from a fresh keyframe.
 */
function pushVideo(accessUnit) {
    const input = videoInput;
    if (!input)
        return;
    if (videoInputFull) {
        if (input.readableLength > 0)
            return;
        if (!splitNalUnits(accessUnit).some(nal => nalType(nal) === NalUnitType.Idr)) {
            broadcast({ type: 'keyframe' });
            return;
        }
        videoInputFull = false;
    }
    else if (input.readableLength > VIDEO_INPUT_MAX) {
        videoInputFull = true;
        return;
    }
    input.push(accessUnit);
}
startVideoInput();
// ---- Session -------------------------------------------------------------------------------
let sock;
let manager;
let status = 'connecting';
let qr;
/** Bumped for every new QR so the page reloads the image. */
let qrVersion = 0;
let me;
/** Our own user jids (phone number and LID), to leave ourselves out of the roster counts. */
let ownJids = [];
let lastError;
const log = [];
const userOf = (jid) => jid.replace(/:\d+@/, '@');
function note(text) {
    log.push({ t: Date.now(), text });
    if (log.length > 200)
        log.shift();
    console.log(text);
    changed();
}
async function connect() {
    status = 'connecting';
    const { state, saveCreds } = await useMultiFileAuthState(AUTH);
    const socket = makeWASocket({
        auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
        logger,
        markOnlineOnConnect: false
    });
    sock = socket;
    socket.ev.on('creds.update', saveCreds);
    socket.ev.on('connection.update', update => {
        if (sock !== socket)
            return;
        if (update.qr) {
            qr = update.qr;
            qrVersion++;
            status = 'qr';
            note('QR ready: scan it from WhatsApp > Linked devices > Link a device');
        }
        if (update.connection === 'open') {
            status = 'open';
            qr = undefined;
            me = socket.user && userOf(socket.user.id);
            ownJids = [socket.user?.id, socket.user?.lid].filter((j) => !!j).map(userOf);
            note(`linked as ${me}`);
            attachCalls(socket);
        }
        if (update.connection === 'close') {
            const code = update.lastDisconnect?.error?.output
                ?.statusCode;
            void manager?.destroy();
            manager = undefined;
            if (code === DisconnectReason.loggedOut) {
                status = 'loggedOut';
                note('logged out; press "Link again" for a new QR');
                return;
            }
            status = 'closed';
            note(`connection closed (${code ?? update.lastDisconnect?.error?.message}); reconnecting`);
            setTimeout(() => void connect().catch(fail), code === DisconnectReason.restartRequired ? 0 : 2000);
        }
        changed();
    });
}
function fail(error) {
    lastError = String(error?.message ?? error);
    note(`error: ${lastError}`);
}
let incoming;
function attachCalls(socket) {
    const calls = createCallManager(socket, {
        dialRelay: createNodeDatachannelDialer({
            onSendStats: stats => {
                if (stats.shedAll || stats.maxBacklog > 15_000)
                    logger.warn({ relay: stats }, 'relay send backlog');
                else
                    logger.debug({ relay: stats }, 'relay send');
            }
        })
    });
    manager = calls;
    calls.on('incoming', (ringing) => {
        incoming = ringing;
        const kind = `${ringing.isVideo ? 'video' : 'voice'}${ringing.isGroup ? ' group' : ''}`;
        note(`incoming ${kind} call from ${ringing.callerPn ?? ringing.caller}`);
    });
    calls.on('missed', (callId, reason) => {
        if (incoming?.id === callId)
            incoming = undefined;
        note(`missed call (${reason})`);
    });
    calls.on('endedElsewhere', (callId, outcome) => {
        if (incoming?.id === callId)
            incoming = undefined;
        note(`call ${outcome} on another device`);
    });
    calls.on('error', (error) => note(`call manager error: ${error.message}`));
}
// ---- The current call and what Baileys measures --------------------------------------------
let call;
/** A real video request from the other side since the call started or since Baileys last stopped video. */
let upgradeRequested = false;
let acceptedAt;
let fpsAtAccept = 0;
let framesSinceAccept = 0;
/** Rotation Baileys reports for its own video, quarter turns. */
let localOrientation = 0;
/** Rotation the other side reports in its video state, quarter turns. */
let reportedOrientation;
/** How Baileys shares its screen: with WhatsApp's group screen-share signal, or as plain video (1:1). */
let screen;
let link;
let left = 0;
const loudAudio = [];
/** RMS of each inbound audio chunk over the last 2 s, for the level readout. */
const audioLevels = [];
/** Inbound video by sender (user jid): frame times, last orientation (degrees) and device. */
const senders = new Map();
let selectedSender;
let waitForKeyframe = true;
let remoteVideoSize;
function fpsOf(frames, now) {
    while (frames.length && frames[0] < now - 2000)
        frames.shift();
    return Math.round(frames.length / 2);
}
function selected() {
    const jid = selectedSender ?? senders.keys().next().value;
    const sender = jid === undefined ? undefined : senders.get(jid);
    return jid && sender ? { jid, orientation: sender.orientation } : undefined;
}
/** Other participants of a group call, from the latest roster. */
function roster() {
    return (call?.groupState?.snapshot?.participants ?? []).filter(p => !ownJids.includes(userOf(p.jid)));
}
function measure() {
    const now = Date.now();
    while (loudAudio.length && loudAudio[0].t < now - 2000)
        loudAudio.shift();
    while (audioLevels.length && audioLevels[0].t < now - 2000)
        audioLevels.shift();
    let videoInFps = 0;
    for (const sender of senders.values())
        videoInFps += fpsOf(sender.frames, now);
    const states = call && call.status !== 'ended' ? call.videoStates : undefined;
    return {
        status: call?.status,
        ringing: !!incoming,
        audioInLoudMs: Math.round(loudAudio.reduce((sum, a) => sum + a.ms, 0)),
        // Loudest chunk RMS and sample peak in the last 2 s, in dBFS (speech at a normal level is about -20).
        audioInRmsDb: dbfs(Math.max(0, ...audioLevels.map(a => a.rms))),
        audioInPeakDb: dbfs(Math.max(0, ...audioLevels.map(a => a.peak))),
        videoInFps,
        localVideo: states?.local,
        peerVideo: states?.peer,
        upgradeRequested,
        acceptedAt,
        framesSinceAccept,
        fpsAtAccept,
        peerOrientation: reportedOrientation ?? (selected()?.orientation ?? 0) / 90,
        connected: roster().filter(p => p.state === 'connected').length,
        left
    };
}
const dbfs = (amplitude) => (amplitude > 0 ? Math.round(20 * Math.log10(amplitude / 32768)) : -96);
/** Subscribes to the other side's audio; again if `call.peer` changes mid-call. Forwards video frames. */
function receive(current) {
    let peer;
    let audio;
    const subscribe = () => {
        if (current.status === 'ended' || current.peer === peer)
            return;
        peer = current.peer;
        audio?.destroy();
        // For a group call this is the engine's mix of everyone, keyed by `<call-id>@call`.
        audio = current.receiver.subscribe(peer);
        audio.on('data', (chunk) => {
            if (call !== current)
                return;
            const pcm = new Int16Array(chunk.buffer, chunk.byteOffset, Math.floor(chunk.byteLength / 2));
            let sum = 0;
            let peak = 0;
            for (const sample of pcm) {
                sum += sample * sample;
                if (Math.abs(sample) > peak)
                    peak = Math.abs(sample);
            }
            audioLevels.push({ t: Date.now(), rms: Math.sqrt(sum / Math.max(1, pcm.length)), peak });
            if (Math.sqrt(sum / Math.max(1, pcm.length)) > 330)
                loudAudio.push({ t: Date.now(), ms: (pcm.length * 1000) / SAMPLE_RATE });
            sendBinary(TAG.remoteAudio, chunk);
        });
        current.requestKeyframe();
    };
    const onFrame = (frame) => {
        if (call !== current)
            return;
        const now = Date.now();
        const sender = senders.get(frame.sender) ?? { frames: [], orientation: 0, device: frame.device };
        senders.set(frame.sender, sender);
        sender.frames.push(now);
        sender.orientation = frame.orientation;
        sender.device = frame.device;
        if (acceptedAt !== undefined)
            framesSinceAccept++;
        if (selected()?.jid !== frame.sender)
            return;
        if (waitForKeyframe && !frame.keyframe)
            return;
        waitForKeyframe = false;
        sendBinary(TAG.remoteVideo, frame.data);
    };
    current.videoReceiver.on('frame', onFrame);
    const timer = setInterval(subscribe, 1000);
    current.once('active', subscribe);
    subscribe();
    current.once('ended', () => {
        clearInterval(timer);
        audio?.destroy();
        current.videoReceiver.off('frame', onFrame);
    });
}
let subscriptions = [];
function track(next) {
    for (const subscription of subscriptions)
        subscription.unsubscribe();
    call = next;
    callOrigin = undefined;
    upgradeRequested = false;
    acceptedAt = undefined;
    fpsAtAccept = framesSinceAccept = 0;
    localOrientation = 0;
    reportedOrientation = undefined;
    screen = undefined;
    left = 0;
    loudAudio.length = 0;
    audioLevels.length = 0;
    senders.clear();
    selectedSender = undefined;
    waitForKeyframe = true;
    remoteVideoSize = undefined;
    subscriptions = [next.subscribe(audioPlayer), next.subscribe(videoPlayer)];
    next.on('stateChange', (_old, state) => {
        note(`call ${state.status}${state.endReason ? ` (${JSON.stringify(state.endReason)})` : ''}`);
    });
    next.on('videoUpgradeRequest', () => {
        upgradeRequested = true;
        note('the other side asks to switch to video');
    });
    next.on('peerVideo', (state) => note(`other side's video: ${state}`));
    next.on('debug', (event) => {
        if (event.type !== 'peerVideoStateChanged' || typeof event.orientation !== 'number')
            return;
        if (event.orientation !== reportedOrientation)
            note(`other side reports orientation ${event.orientation * 90}°`);
        reportedOrientation = event.orientation;
    });
    next.on('keyframeNeeded', () => broadcast({ type: 'keyframe' }));
    next.on('participantJoin', (p) => note(`${p.jid} joined`));
    next.on('participantLeave', (p) => {
        if (!ownJids.includes(userOf(p.jid)))
            left++;
        note(`${p.jid} left`);
    });
    next.on('screenShare', (who, state) => note(`screen share by ${who}: ${String(state)}`));
    next.on('error', (error) => note(`call error: ${error.message}`));
    receive(next);
    return next;
}
function live() {
    if (!call || call.status === 'ended')
        throw new Error('no call in progress');
    return call;
}
/** A place, join or answer is waiting for its call. */
let starting = false;
/** One call at a time: the players, the page and the measurements all follow the current call. */
function noCallInProgress() {
    if (starting)
        throw new Error('a call is being set up; wait for it');
    if (call && call.status !== 'ended')
        throw new Error('a call is in progress; hang it up first');
}
/** The row and attempt of the checklist step that asked for this call, if one did. */
let callOrigin;
function originOf(c) {
    const target = rows.find(r => r.id === c.rowId);
    const step = target && stepsFor(target).find(s => s.id === c.stepId);
    return target && step ? { rowId: target.id, attempt: step.attempt ?? 1 } : undefined;
}
/**
 * Starts a call and makes it the current one, tied to the checklist step that asked for it. The slot
 * is held while `create` runs, so a second start cannot slip in; a failed start frees it.
 */
async function startCall(c, create) {
    noCallInProgress();
    starting = true;
    try {
        const next = await create();
        track(next);
        callOrigin = originOf(c);
        return { callId: next.id };
    }
    finally {
        starting = false;
    }
}
/**
 * Screen share starts and stops run one after another, so a Stop sent during a start undoes it.
 * Each is bound to the call that was current when it was sent and refused once that call is gone.
 */
let screenQueue = Promise.resolve();
function queueScreen(operation) {
    const target = live();
    const stillCurrent = () => {
        if (call !== target || target.status === 'ended')
            throw new Error('the call changed; screen share not changed');
    };
    const run = () => {
        stillCurrent();
        return operation(target, stillCurrent);
    };
    const next = screenQueue.then(run, run);
    screenQueue = next.catch(() => { });
    return next;
}
function needManager() {
    if (!manager)
        throw new Error('not linked yet');
    return manager;
}
const userJid = (value) => {
    const number = String(value ?? '').replace(/\D/g, '');
    if (number.length < 8)
        throw new Error('enter the full number with country code');
    return `${number}@s.whatsapp.net`;
};
/**
 * The engine never marks a group or call-link call connected (wacore voip_control registry.rs,
 * direct_media_connected_if_current); Call reports it `active` once the roster shows someone else
 * connected. Media can arrive before that, so say so when such a call works but is not active yet.
 */
function groupWarning(m) {
    if (!call?.isGroup || call.status === 'active' || call.status === 'ended')
        return undefined;
    const signs = [
        m.connected && `${m.connected} connected in the roster`,
        m.audioInLoudMs && 'sound arriving',
        m.videoInFps && 'video arriving'
    ].filter(Boolean);
    if (!signs.length)
        return undefined;
    return `The call works (${signs.join(', ')}) but Baileys still reports "${call.status}": a group or call-link call becomes active only once the roster shows another participant connected. The group checklist checks the roster.`;
}
// ---- Results -------------------------------------------------------------------------------
function loadResults() {
    let text;
    try {
        text = readFileSync(RESULTS, 'utf8');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return [];
        throw error;
    }
    try {
        return JSON.parse(text).rows.map(normalizeRow);
    }
    catch (error) {
        // Keep the unreadable file: the next save would overwrite it.
        const aside = `${RESULTS}.unreadable-${Date.now()}`;
        renameSync(RESULTS, aside);
        console.error(`could not read ${RESULTS} (${error.message}); moved it to ${aside}`);
        return [];
    }
}
let rows = loadResults();
/** Writes the whole matrix to a temporary file and renames it over results.json, then adopts it. */
function saveResults(next) {
    const temporary = `${RESULTS}.tmp`;
    writeFileSync(temporary, JSON.stringify({ savedAt: new Date().toISOString(), account: me, rows: next }, null, 2));
    renameSync(temporary, RESULTS);
    rows = next;
}
/** Changes a copy of one row and saves it; the matrix in memory only changes once the file has. */
function updateRow(id, change) {
    const index = rows.findIndex(r => r.id === id);
    if (index < 0)
        throw new Error('no such row');
    const copy = { ...rows[index], results: { ...rows[index].results } };
    change(copy);
    saveResults(rows.map((r, i) => (i === index ? copy : r)));
}
async function run(c) {
    switch (c.cmd) {
        case 'place':
            return startCall(c, () => needManager().place(userJid(c.number), { video: !!c.video }));
        case 'placeGroup': {
            const numbers = Array.isArray(c.numbers) ? c.numbers.filter(n => String(n).replace(/\D/g, '')) : [];
            const group = String(c.groupJid ?? '').trim() || undefined;
            if (group && !group.endsWith('@g.us'))
                throw new Error('a group JID ends with @g.us');
            if (!numbers.length && !group)
                throw new Error('enter numbers, a group JID, or both');
            const video = !!c.video;
            return startCall(c, () => numbers.length
                ? needManager().placeGroupCall(numbers.map(userJid), { video, group })
                : needManager().placeGroupCall(group, { video }));
        }
        case 'createLink': {
            const created = await needManager().createCallLink(c.media === 'video' ? 'video' : 'audio');
            link = created.url;
            note(`call link: ${link}`);
            return { url: link };
        }
        case 'joinLink': {
            const target = String(c.link ?? '').trim() || link;
            if (!target)
                throw new Error('paste a call link, or create one first');
            return startCall(c, () => needManager().joinCallLink(target, { video: !!c.video }));
        }
        case 'answer': {
            if (!incoming)
                throw new Error('nothing is ringing');
            const ringing = incoming;
            const video = c.video === undefined ? ringing.isVideo : !!c.video;
            return startCall(c, async () => {
                try {
                    const accepted = await ringing.accept({ video });
                    if (incoming === ringing)
                        incoming = undefined;
                    return accepted;
                }
                catch (error) {
                    // Keep the offer (to answer it another way) while the manager still has it ringing.
                    if (incoming === ringing && !manager?.ringing.has(ringing.id))
                        incoming = undefined;
                    throw error;
                }
            });
        }
        case 'reject': {
            if (!incoming)
                throw new Error('nothing is ringing');
            const ringing = incoming;
            // Cleared only once it worked: the manager refuses a reject while an answer is in flight.
            await ringing.reject();
            if (incoming === ringing)
                incoming = undefined;
            return {};
        }
        case 'invite':
            await live().invite(userJid(c.number));
            return {};
        case 'ring':
            await live().ring(userJid(c.number));
            return {};
        case 'hangup':
            await live().hangup();
            return {};
        case 'mute':
            await live().setMuted(true);
            return {};
        case 'unmute':
            await live().setMuted(false);
            return {};
        case 'upgrade':
            await live().startVideo();
            return {};
        case 'acceptUpgrade': {
            const current = live();
            fpsAtAccept = measure().videoInFps;
            await current.acceptVideo();
            acceptedAt = Date.now();
            framesSinceAccept = 0;
            upgradeRequested = false;
            return {};
        }
        case 'cameraOn': {
            const current = live();
            // Back on after stopVideo() in a video call; in a voice call that is an upgrade request.
            await current.resumeVideo().catch(() => current.startVideo());
            return {};
        }
        case 'cameraOff':
            await live().stopVideo();
            return {};
        case 'downgrade':
            // WhatsApp has no "switch to voice" message: a call is voice once neither side sends video.
            await live().stopVideo();
            upgradeRequested = false;
            acceptedAt = undefined;
            return {};
        case 'orientation': {
            const turns = Number(c.quarterTurns);
            if (![0, 1, 2, 3].includes(turns))
                throw new Error('orientation is 0, 1, 2 or 3 quarter turns');
            await live().setVideoOrientation(turns);
            localOrientation = turns;
            return {};
        }
        case 'screenShareOn':
            return queueScreen(async (current, stillCurrent) => {
                if (!current.isGroup) {
                    // The engine has no 1:1 screen share: the page sends the screen as Baileys' ordinary video.
                    if (!current.videoEnabled)
                        throw new Error("turn Baileys' video on first (Camera on, or Ask for video)");
                    screen = 'video';
                    return { mode: screen };
                }
                if (!current.videoEnabled)
                    await current.resumeVideo().catch(() => current.startVideo());
                stillCurrent();
                await current.startScreenShare();
                stillCurrent();
                screen = 'group';
                return { mode: screen };
            });
        case 'screenShareOff':
            return queueScreen(async (current, stillCurrent) => {
                if (screen === 'group')
                    await current.stopScreenShare();
                stillCurrent();
                screen = undefined;
                return {};
            });
        case 'selectVideoSender':
            selectedSender = c.jid ? String(c.jid) : undefined;
            waitForKeyframe = true;
            call?.requestKeyframe();
            return {};
        case 'setAudio': {
            const kind = String(c.kind);
            audioSource =
                kind === 'mic'
                    ? { kind: 'mic' }
                    : kind === 'silence'
                        ? { kind: 'silence' }
                        : { kind: 'tone', hz: Number(c.hz) || 440 };
            micQueue.length = 0;
            return {};
        }
        case 'videoFormat': {
            const width = Number(c.width) & ~1;
            const height = Number(c.height) & ~1;
            if (width > 0 && height > 0 && (width !== videoFormat.width || height !== videoFormat.height)) {
                videoFormat = { width, height };
                startVideoInput();
            }
            return {};
        }
        case 'remoteVideoSize':
            remoteVideoSize = { width: Number(c.width), height: Number(c.height) };
            return {};
        case 'keyframe':
            waitForKeyframe = true;
            call?.requestKeyframe();
            return {};
        case 'pairCode': {
            if (!sock || status === 'open')
                throw new Error('already linked');
            return { code: await sock.requestPairingCode(String(c.number ?? '').replace(/\D/g, '')) };
        }
        case 'relink':
            await sock?.logout().catch(() => { });
            sock?.end(undefined);
            rmSync(AUTH, { recursive: true, force: true });
            await connect();
            return {};
        case 'addRow': {
            const added = { ...parseCounterpart(c, `r${Date.now().toString(36)}`), results: {} };
            saveResults([...rows, added]);
            return { id: added.id };
        }
        case 'removeRow':
            saveResults(rows.filter(r => r.id !== c.rowId));
            return {};
        case 'record':
            updateRow(c.rowId, target => {
                const step = stepsFor(target).find(s => s.id === c.stepId);
                const auto = step && stepVerdict(target, step, measure(), callOrigin);
                record(target, String(c.stepId), c.verdict, c.note ? String(c.note) : undefined, auto && `${auto.verdict}: ${auto.detail}`);
            });
            return {};
        case 'clearRow':
            updateRow(c.rowId, target => {
                target.results = {};
            });
            return {};
    }
    throw new Error(`unknown command ${c.cmd}`);
}
// ---- State for the page --------------------------------------------------------------------
function state() {
    const m = measure();
    const now = Date.now();
    const current = call && call.status !== 'ended' ? call : undefined;
    const group = current?.groupState;
    return {
        type: 'state',
        session: { status, qr: status === 'qr' && qr ? qrVersion : 0, me, lastError },
        incoming: incoming && {
            from: incoming.callerPn ?? incoming.caller,
            name: incoming.name,
            video: incoming.isVideo,
            group: incoming.isGroup
        },
        call: call && {
            id: call.id,
            status: call.status,
            direction: call.direction,
            peer: call.peer,
            group: call.isGroup,
            muted: current?.muted,
            video: current?.videoEnabled,
            endReason: call.state.endReason,
            localOrientation,
            screen
        },
        link,
        groupWarning: groupWarning(m),
        mediaStats: current?.mediaStats,
        roster: roster().map(p => ({
            jid: p.jid,
            state: p.state ?? 'unknown',
            devices: p.devices.map(d => d.platform ?? '?'),
            fps: fpsOf(senders.get(userOf(p.jid))?.frames ?? [], now),
            orientation: senders.get(userOf(p.jid))?.orientation,
            screen: group?.screenShares.some(s => userOf(s.participant) === userOf(p.jid) && s.state === 'started'),
            hand: group?.raisedHands.some(j => userOf(j) === userOf(p.jid))
        })),
        senders: [...senders.entries()].map(([jid, s]) => ({ jid, fps: fpsOf(s.frames, now), orientation: s.orientation })),
        selectedSender: selected()?.jid,
        reportedOrientation,
        audioSource,
        measure: m,
        remoteVideoSize,
        // Live automatic verdicts by row and step; null where the current call is not that step's call.
        auto: Object.fromEntries(rows.map(r => [
            r.id,
            Object.fromEntries(stepsFor(r)
                .filter(step => step.auto)
                .map(step => [step.id, stepVerdict(r, step, m, callOrigin) ?? null]))
        ])),
        rows: rows.map(r => {
            const steps = stepsFor(r).map(step => ({ ...step, blocked: blockedBy(r, step) }));
            return { ...r, title: rowTitle(r), steps, summary: summarize(r) };
        }),
        log: log.slice(-40)
    };
}
// ---- HTTP and WebSocket --------------------------------------------------------------------
const sockets = new Set();
let pushTimer;
function broadcast(message) {
    const text = JSON.stringify(message);
    for (const socket of sockets)
        if (socket.readyState === socket.OPEN)
            socket.send(text);
}
function changed() {
    pushTimer ??= setTimeout(() => {
        pushTimer = undefined;
        broadcast(state());
    }, 100);
}
function sendBinary(tag, payload) {
    if (!sockets.size)
        return;
    const frame = new Uint8Array(payload.length + 1);
    frame[0] = tag;
    frame.set(payload, 1);
    for (const socket of sockets)
        if (socket.readyState === socket.OPEN && socket.bufferedAmount < 4_000_000)
            socket.send(frame);
}
function qrSvg(text) {
    const require = createRequire(import.meta.url);
    const QRCode = require('qrcode-terminal/vendor/QRCode');
    const level = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel');
    const code = new QRCode(-1, level.L);
    code.addData(text);
    code.make();
    const n = code.getModuleCount();
    let path = '';
    for (let r = 0; r < n; r++)
        for (let c = 0; c < n; c++)
            if (code.isDark(r, c))
                path += `M${c + 4} ${r + 4}h1v1h-1z`;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 8} ${n + 8}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${path}"/></svg>`;
}
const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const send = (type, body, extra = {}) => {
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', ...extra });
        res.end(body);
    };
    if (req.method !== 'GET') {
        res.writeHead(405);
        return res.end();
    }
    if (path === '/')
        return send('text/html; charset=utf-8', readFileSync(join(here, 'page.html')));
    if (path === '/page.js')
        return send('text/javascript; charset=utf-8', readFileSync(join(here, 'page.js')));
    if (path === '/qr.svg' && qr)
        return send('image/svg+xml', qrSvg(qr));
    if (path === '/results.json') {
        const body = JSON.stringify({ exportedAt: new Date().toISOString(), account: me, rows }, null, 2);
        return send('application/json', body, { 'content-disposition': 'attachment; filename="call-test-results.json"' });
    }
    res.writeHead(404);
    res.end();
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
server.on('upgrade', (req, socket, head) => {
    // Only this page may connect: refuse other origins (a site in another tab, for example).
    const origin = req.headers.origin;
    if (!origin || new URL(origin).host !== req.headers.host)
        return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => {
        sockets.add(ws);
        ws.send(JSON.stringify(state()));
        ws.on('close', () => sockets.delete(ws));
        ws.on('message', (data, binary) => {
            if (binary) {
                const bytes = data;
                const payload = bytes.subarray(1);
                if (bytes[0] === TAG.mic && audioSource.kind === 'mic') {
                    pushMic(new Int16Array(payload.buffer.slice(payload.byteOffset, payload.byteOffset + (payload.byteLength & ~1))));
                }
                if (bytes[0] === TAG.camera)
                    pushVideo(Buffer.from(payload));
                return;
            }
            let message;
            try {
                message = JSON.parse(String(data));
                if (typeof message?.cmd !== 'string')
                    throw new Error('a command needs a "cmd"');
            }
            catch (error) {
                ws.send(JSON.stringify({ type: 'reply', error: `bad command: ${error.message}` }));
                return;
            }
            run(message).then(result => ws.send(JSON.stringify({ type: 'reply', id: message.id, result })), (error) => ws.send(JSON.stringify({ type: 'reply', id: message.id, error: error.message })));
            changed();
        });
    });
});
setInterval(() => broadcast(state()), 1000);
server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE' ? `port ${PORT} is in use; pick another with --port` : error.message);
    process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
    console.log(`call tester: http://127.0.0.1:${PORT}`);
    console.log(`data (auth, results.json, baileys.log): ${DATA}`);
    if (logLevel === 'trace') {
        console.log('baileys.log holds every stanza, with phone numbers, JIDs and payloads: check it before you share it');
    }
});
void connect().catch(fail);
