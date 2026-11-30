declare module "virtual:react-router/server-build" {
  const build: import("react-router").ServerBuild;
  export = build;
}

// The Workers runtime provides this module. Its types come from @cloudflare/workers-types, and this empty
// declaration merges with them. It declares the module in the project for the import checks.
declare module "cloudflare:sockets" {}
