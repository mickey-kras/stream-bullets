import { defineConfig } from "drizzle-kit";

export default defineConfig({
  out: "./drizzle",
  // db/schema.ts re-exports the other schema files. The chatbot table has its own entry: that file is at its size limit.
  schema: ["./db/schema.ts", "./db/chat-bot-schema.ts"],
  dialect: "sqlite",
});
