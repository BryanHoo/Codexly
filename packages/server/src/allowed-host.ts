import { isIP } from "node:net";
import { domainToASCII } from "node:url";

const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export function normalizeAllowedHost(value: string): string {
  const normalized = domainToASCII(value).toLowerCase();
  const labels = normalized.split(".");
  if (
    value === "" ||
    value !== value.trim() ||
    normalized.length > 253 ||
    isIP(normalized) !== 0 ||
    labels.some((label) => !DOMAIN_LABEL_PATTERN.test(label))
  ) {
    throw new Error(
      "Invalid allowed Host; expected a domain name without scheme, port, or wildcard",
    );
  }
  return normalized;
}
