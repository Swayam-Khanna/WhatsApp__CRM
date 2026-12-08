import type { MetadataRoute } from "next";

/**
 * Allow crawlers to fetch HTML/headers so Googlebot sees the global
 * `X-Robots-Tag: noindex, nofollow` HTTP header and `<meta name="robots" content="noindex">`
 * and completely removes `crm.prajnaa.in` from Google Search results.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: ["/api/"],
      },
    ],
  };
}
