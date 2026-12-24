import { allowTestDoubles } from "./test-doubles";

// The tests written before identities and execution grants existed use plain actors and a fake
// executor. `security-gate.test.ts` turns this off again and runs against the real rules.
allowTestDoubles(true);
