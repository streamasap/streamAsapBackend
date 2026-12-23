import winston from "winston";

const logger = winston.createLogger({
  // silent: !(process.env.NODE_ENV === 'development' && process.env.APP_LOG_ENABLED === 'false'),
  level: process.env.NODE_ENV === "development" ? "debug" : "info",
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.splat(),
    winston.format.printf(({ level, message, timestamp, ...metadata }) => {
      const details = Object.keys(metadata).length > 0
        ? ` ${JSON.stringify(metadata, (_key, value) => value instanceof Error
          ? { name: value.name, message: value.message, stack: value.stack }
          : value)}`
        : '';
      return `${timestamp} [${level.toUpperCase()}]: ${message}${details}`;
    })
  ),
  transports: [
    new winston.transports.Console(),
    // new winston.transports.File({ filename: "logs/error.log", level: "error" }),
    // new winston.transports.File({ filename: "logs/combined.log" }),
  ],
});

export default logger;
