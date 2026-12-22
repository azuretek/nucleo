import { nucleoDocsUrl } from "../../lib/product-links.ts";
export function channelDocsUrl(channelId: string): string {
  return nucleoDocsUrl(`channels/${encodeURIComponent(channelId)}`);
}
