import type { LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import { appContext } from "../env";
import { legal, type LegalDetails } from "../legal";

const detailsSchema = z
  .object({
    operatorName: z.string().trim().min(1).max(200),
    operatorCountry: z.string().trim().min(1).max(100),
    policyEffectiveDate: z.iso.date(),
  })
  .strict();

// Only approved public fields leave the server. Never log the secret or parse errors. The effective date on the
// pages is the version of the policy that sign-up records, once the details are set (see the route loaders).
export function legalLoader({ context }: LoaderFunctionArgs): LegalDetails {
  const { env } = context.get(appContext);
  const value: string | undefined = env.LEGAL_DETAILS;
  // Production never serves the placeholder draft: it fails closed until the details are set.
  if (value === undefined && env.APP_ENV === "production")
    throw new Response("Legal details are not configured.", { status: 503 });
  if (value === undefined) return { ...legal };
  try {
    return { ...legal, ...detailsSchema.parse(JSON.parse(value)) };
  } catch {
    throw new Response("Legal details are not configured correctly.", { status: 503 });
  }
}
