import type { RelayEndpoint } from '../host.js';
/**
 * The UDP, passive-relay answer from WAWebVoipRelayConnectionUtils.createAnswerSdp, with the web
 * client port as a second candidate so ICE settles on whichever one the relay answers.
 */
export declare function buildRelayAnswerSdp(offer: string, { ip, port, iceUfrag, icePwd }: RelayEndpoint): string;
