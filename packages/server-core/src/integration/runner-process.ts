import { NEVER_ENDS, createWorld, writing, type WorldConfig } from "./world";

/** A server in a process of its own, for the test to kill while its task is running. */
const { config, sessionId } = JSON.parse(process.env.LIESTRO_IT_JOB ?? "{}") as { config: WorldConfig; sessionId: string };

const world = createWorld(config);
const people = await world.openFor(sessionId);
await people.ready("t", writing("begun"));
console.log(await world.run(sessionId, "t", NEVER_ENDS));
