import commonjs from "@rollup/plugin-commonjs";
import nodeResolve from "@rollup/plugin-node-resolve";
import typescript from "@rollup/plugin-typescript";

// One ES module for the Node.js runtime of Stream Deck (manifest `Nodejs.Version`).
export default {
  input: "src/plugin.ts",
  output: { file: "com.streambullets.deck.sdPlugin/bin/plugin.js", format: "es", sourcemap: false },
  plugins: [
    typescript({ noEmit: false, outDir: "com.streambullets.deck.sdPlugin/bin" }),
    nodeResolve({ exportConditions: ["node"], preferBuiltins: true, extensions: [".ts", ".mjs", ".js", ".json"] }),
    commonjs(),
  ],
};
