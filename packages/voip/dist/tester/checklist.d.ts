/**
 * The test matrix: rows the user lists and, for each, a checklist of steps. A row is a 1:1
 * counterpart (a number, a platform, who calls, voice or video) or a group call (several
 * participants, how it starts). Baileys-side steps run with a button; steps on other devices are
 * instructions. Steps Baileys can measure get an automatic verdict.
 */
export declare const PLATFORMS: {
    readonly android: "Android";
    readonly iphone: "iPhone";
    readonly waweb: "WhatsApp Web";
    readonly 'desktop-windows': "WhatsApp Desktop (Windows)";
    readonly 'desktop-mac': "WhatsApp Desktop (Mac)";
};
export type Platform = keyof typeof PLATFORMS;
export type Media = 'voice' | 'video';
export interface Participant {
    /** Digits only, with country code. */
    number: string;
    platform: Platform;
}
export interface DirectRow {
    kind: 'direct';
    id: string;
    number: string;
    platform: Platform;
    direction: 'baileys-calls' | 'they-call';
    media: Media;
}
export interface GroupRow {
    kind: 'group';
    id: string;
    /** The other people in the call (two or more). The first one starts it in `they-call`. */
    participants: Participant[];
    /** Optional WhatsApp group the call belongs to (`...@g.us`). */
    groupJid?: string;
    /** Baileys rings everyone, Baileys makes a call link everyone joins, or someone else calls. */
    start: 'baileys-calls' | 'link' | 'they-call';
    media: Media;
}
export type Counterpart = DirectRow | GroupRow;
/** Things the page can do on the Baileys side. */
export type Action = 'place' | 'placeGroup' | 'linkCall' | 'answer' | 'hangup' | 'mute' | 'unmute' | 'cameraOn' | 'cameraOff' | 'upgrade' | 'downgrade' | 'acceptUpgrade' | 'screenShareOn' | 'screenShareOff' | 'rotate90' | 'rotate0';
/** What Baileys can check by itself. */
export type AutoCheck = 'ringingIn' | 'ringingOut' | 'active' | 'ended' | 'audioIn' | 'audioSilent' | 'videoIn' | 'videoStopped' | 'voiceOnly' | 'upgradeRequested' | 'videoAfterAccept' | 'peerRotated' | 'rosterConnected' | 'participantLeft';
export interface Step {
    id: string;
    /** Who acts: Baileys (a button on the page) or the people on the other devices. */
    who: 'baileys' | 'other';
    instruction: string;
    action?: Action;
    auto?: AutoCheck;
    /** What to confirm by looking or listening. */
    question?: string;
    /** A step that must have passed first; until then this step cannot pass or run. */
    after?: string;
    /** Which of the row's calls the step is about (the 1:1 checklist calls twice). Defaults to 1. */
    attempt?: 2;
}
/** The row and attempt whose Baileys-side step started the current call. */
export interface CallOrigin {
    rowId: string;
    attempt: number;
}
/** Video states that mean "no video in this direction", as WhatsApp decides whether a call is video. */
export declare const INACTIVE_VIDEO: string[];
/** What the Baileys side measures, refreshed every second. */
export interface Measure {
    /** Status of the current call, or undefined when there is none. */
    status?: string;
    /** An incoming call is ringing. */
    ringing: boolean;
    /** Milliseconds of loud inbound audio in the last 2 s. */
    audioInLoudMs: number;
    audioInRmsDb: number;
    audioInPeakDb: number;
    /** Inbound video frames per second over the last 2 s. */
    videoInFps: number;
    /** WhatsApp's video state of each direction (1:1 calls). */
    localVideo?: string;
    peerVideo?: string;
    /** The other side asked to switch to video (a real upgrade request) and was not answered yet. */
    upgradeRequested: boolean;
    /** Since Baileys accepted a video request: inbound frames, and the frame rate at the moment it accepted. */
    acceptedAt?: number;
    framesSinceAccept: number;
    fpsAtAccept: number;
    /** Rotation the other side reports, quarter turns (from its video state or its frames). */
    peerOrientation: number;
    /** Group calls: other participants whose state is `connected`, and how many left so far. */
    connected: number;
    left: number;
}
export type Verdict = 'pass' | 'fail' | 'skip';
export interface StepResult {
    verdict: Verdict;
    note?: string;
    /** What the automatic check saw when the verdict was recorded. */
    auto?: string;
    at: number;
}
export type Row = Counterpart & {
    results: Record<string, StepResult>;
};
export declare const LOUD_MS = 500;
export declare const MIN_FPS = 3;
export declare const MIN_NEW_FRAMES = 10;
/** Parses what the user typed into a row, or throws with the reason. */
export declare function parseCounterpart(input: Record<string, unknown>, id: string): Counterpart;
/** Rows saved before group rows existed have no `kind`. */
export declare function normalizeRow(row: Row): Row;
export declare function rowTitle(c: Counterpart): string;
/** The checklist for one row, in order. */
export declare function stepsFor(c: Counterpart): Step[];
/**
 * The automatic verdict of a check against what Baileys measures now. `waiting` means "not seen
 * yet": checks are live, so the page keeps showing them until the user records a verdict.
 */
export declare function autoVerdict(check: AutoCheck, m: Measure): {
    verdict: 'pass' | 'waiting';
    detail: string;
};
/**
 * The automatic verdict of one step of a row, or undefined when the current call was not started
 * by this row's checklist for the step's attempt: then the call belongs to another row (or to the
 * plain call controls) and says nothing about this step. Ringing comes before any call to tie it to.
 */
export declare function stepVerdict(row: Row, step: Step, m: Measure, origin: CallOrigin | undefined): {
    verdict: 'pass' | 'waiting';
    detail: string;
} | undefined;
export declare function summarize(row: Row): {
    pass: number;
    fail: number;
    skip: number;
    pending: number;
    total: number;
};
/** Why a step cannot pass or run yet, or undefined when it can. */
export declare function blockedBy(row: Row, step: Step): string | undefined;
/**
 * Records a verdict. Refuses step ids that are not in the row's checklist, and a pass for a step
 * whose prerequisite has not passed (fail and skip are always allowed).
 */
export declare function record(row: Row, stepId: string, verdict: Verdict, note?: string, auto?: string, at?: number): void;
