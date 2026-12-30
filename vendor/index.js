import { connect } from './connect-p2p.js';
import { generatePairKey } from './shared-key.js';
export * from './rtc-adapter.js';
export * from './rtc-chunking.js';
export * from './rtc-data-channel.js';
export { DirectPreferredRace } from './direct-preferred-race.js';
export { connect, generatePairKey };
const remoteP2p = { connect, generatePairKey };
export default remoteP2p;
