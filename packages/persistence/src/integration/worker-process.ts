import { NEVER_ENDS, startServer, type ServerConfig } from "./harness";

/** A runner in a process of its own, for the test to kill while its task is running. */
const { config, sessionId, taskId } = JSON.parse(process.env.LIESTRO_IT_JOB ?? "{}") as {
  config: ServerConfig;
  sessionId: string;
  taskId: string;
};

const server = startServer(config);
console.log(await server.run(sessionId, taskId, NEVER_ENDS));
await server.stop();
