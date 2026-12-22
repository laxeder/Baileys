import type { RelayDialer } from '../host.js';
import { type RelayDialerOptions } from './connection.js';
/**
 * Dials the relay over plain UDP, the way the official Android and iOS apps do: the engine's own
 * packets (its STUN Allocate with the relay token, then SRTP and SRTCP) go to the relay as they are,
 * with no DTLS, SCTP or data channel around them.
 *
 * Use it for sessions whose `<relay>` carries no `<auth_token>`, which is what an Android login
 * receives. The data channel dialers then fall back to the relay token as the ICE ufrag, and the
 * relay never answers that bind. It needs no native dependency. `iceUfrag` and `icePwd` are not
 * used: the credentials travel inside the engine's Allocate.
 */
export declare function createUdpDialer(options?: RelayDialerOptions): RelayDialer;
