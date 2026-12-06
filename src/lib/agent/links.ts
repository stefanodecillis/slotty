/**
 * Descriptor URLs for the human booking pages, for `<link rel="alternate">`
 * and the on-page hint.
 */
import { type BrandDomainFields, getPublicUrlForBrand } from '@/lib/brand/domain';

export interface AgentLinks {
  json: string;
  markdown: string;
}

async function build(path: string, brand?: BrandDomainFields | null): Promise<AgentLinks> {
  const json = `${await getPublicUrlForBrand(brand)}${path}`;
  return { json, markdown: `${json}?format=markdown` };
}

export function agentLinksForSlug(
  slug: string,
  brand?: BrandDomainFields | null,
): Promise<AgentLinks> {
  return build(`/api/agent/links/${encodeURIComponent(slug)}`, brand);
}

export function agentLinksForInvite(
  token: string,
  brand?: BrandDomainFields | null,
): Promise<AgentLinks> {
  return build(`/api/agent/invites/${encodeURIComponent(token)}`, brand);
}

/** Next.js `metadata.alternates` for a booking page. */
export function agentAlternates(links: AgentLinks) {
  return { types: { 'application/json': links.json, 'text/markdown': links.markdown } };
}
