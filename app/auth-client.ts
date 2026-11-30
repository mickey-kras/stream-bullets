import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import { createAuthClient } from "better-auth/react";

// The OAuth provider plugin adds the signed authorization request of an assistant to sign-in requests made on
// /sign-in, so the authorization continues after the provider callback (docs/assistant-integration.md).
export const authClient = createAuthClient({
  plugins: [oauthProviderClient()],
});
