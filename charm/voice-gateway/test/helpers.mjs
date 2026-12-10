/**
 * Shared test helpers. The encoder lives in `src/codec.mjs` now, because the
 * device simulator needs the same one: a test that encodes differently from the
 * real device would prove nothing about the device.
 */
export { createUplinkEncoder } from "../src/codec.mjs";
