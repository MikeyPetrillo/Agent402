// The one site entity every page's structured data names. Every author,
// publisher, creator and provider is a reference to `${baseUrl}/#organization`
// (the site, named as it brands itself), and that entity declares the company
// that operates it (`${baseUrl}/#org`, defined in full on /company) as its
// parent. ledgerShell emits the entity on every page, so a reference always
// resolves inside the page that carries it.
import { ORG_SAME_AS } from "./org-profiles.js";
import { operatorIdentity, HOSTED_ORIGIN, SOFTWARE_NAME } from "./operator-identity.js";

export const SITE_ORG_NAME = "Agent402";
export const COMPANY_NAME = "Havok Holdings LLC";
export const COMPANY_URL = "https://havok.holdings";

export const siteOrgId = (baseUrl) => `${baseUrl}/#organization`;
export const companyOrgId = (baseUrl) => `${baseUrl}/#org`;
/** A reference to the site entity, for author/publisher/creator/provider. */
export const siteOrgRef = (baseUrl) => ({ "@id": siteOrgId(baseUrl) });

/** Whether this server offers MPP on its pages: the shim mounts only with
 *  MPP_SECRET_KEY, so a self-host without it offers x402 alone. The one switch
 *  every page reads (the tool and skill-pack pages, ledgerShell and the site
 *  entity), so one @id never carries two knowsAbout lists. Read at call time. */
export function mppOffered(env = process.env) {
  return !!String(env.MPP_SECRET_KEY || "").trim();
}

/** The site entity in full. `mpp` defaults to this server's MPP switch
 *  (mppOffered); false leaves MPP out of knowsAbout. */
export function siteOrgLd(baseUrl, { mpp = mppOffered() } = {}) {
  const host = (() => { try { return new URL(baseUrl).host; } catch { return String(baseUrl || ""); } })();
  // A server that is not the hosted service is its operator's site, not the
  // hosted company's: its entity carries the operator's own name and contact
  // (or none), and no parent company, profile links or logo that are not its.
  const who = operatorIdentity(baseUrl);
  if (!who.hosted) {
    return {
      "@context": "https://schema.org",
      "@type": "Organization",
      "@id": siteOrgId(baseUrl),
      name: who.siteName || who.name || host,
      url: baseUrl,
      description: `A self-hosted payment server for AI agents at ${host}, ${who.operatedBy}. It runs the open source ${SOFTWARE_NAME} software and is not the hosted service at ${new URL(HOSTED_ORIGIN).host}.`,
      knowsAbout: ["x402", ...(mpp ? ["Machine Payments Protocol (MPP)"] : []), "agentic payments", "AI agents"],
      ...(who.legalEntity ? { legalName: who.legalEntity } : {}),
      ...(who.contactEmail ? { email: who.contactEmail } : {}),
    };
  }
  return {
    "@context": "https://schema.org",
    "@type": "Organization",
    "@id": siteOrgId(baseUrl),
    name: SITE_ORG_NAME,
    alternateName: ["Agent402.Tools", "Agent402 Tools", "agent402.tools"],
    url: baseUrl,
    description: `Agent402.Tools is the payment and trust layer for agentic commerce: agents find, pay for and verify paid calls over x402${mpp ? " and MPP" : ""}, with 500+ ready tools on the same rails, operated by ${COMPANY_NAME}.`,
    disambiguatingDescription: `The payment server, tool catalog and MCP server for AI agents at ${host}, operated by ${COMPANY_NAME}.`,
    knowsAbout: ["Agentic Finance", "AIFI", "x402", ...(mpp ? ["Machine Payments Protocol (MPP)"] : []), "agentic payments", "AI agents"],
    logo: { "@type": "ImageObject", url: `${baseUrl}/logo.png` },
    email: "help@agent402.tools",
    parentOrganization: { "@type": "Organization", "@id": companyOrgId(baseUrl), name: COMPANY_NAME, url: COMPANY_URL },
    sameAs: [...ORG_SAME_AS],
  };
}

/** Who sells what a product page offers: the hosted company on the hosted
 *  service, this server's own operator anywhere else. */
export function sellerOrgLd(baseUrl) {
  const who = operatorIdentity(baseUrl);
  if (who.hosted) return { "@type": "Organization", name: "Havok Holdings LLC" };
  return { "@type": "Organization", name: who.name || who.siteName || "this server's operator" };
}
