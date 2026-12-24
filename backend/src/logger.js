import pino from "pino";

const isTest = process.env.NODE_ENV === "test";
const isDev = !isTest && process.env.NODE_ENV !== "production";

const logger = pino(
  {
    level: isTest ? "silent" : process.env.LOG_LEVEL || "info",
    // Railway reads severity from string levels, not pino's default numbers
    formatters: { level: (label) => ({ level: label }) },
  },
  isDev
    ? pino.transport({
        target: "pino-pretty",
        options: {
          colorize: true,
          translateTime: "SYS:HH:MM:ss",
          ignore: "pid,hostname",
        },
      })
    : undefined,
);

export default logger;
