export const LPCM_SAMPLE_RATE = 44100;
export const LPCM_CHANNELS = 2;
export const LPCM_BYTES_PER_SAMPLE = 2;
export const LPCM_BYTES_PER_FRAME = LPCM_CHANNELS * LPCM_BYTES_PER_SAMPLE;
export const LPCM_MIME = `audio/L16;rate=${LPCM_SAMPLE_RATE};channels=${LPCM_CHANNELS}`;
export const LPCM_CONTENT_FEATURES =
	"DLNA.ORG_PN=LPCM;DLNA.ORG_OP=01;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000";

export function getLpcmFrameCount(durationSeconds: number) {
	return Math.round(durationSeconds * LPCM_SAMPLE_RATE);
}
