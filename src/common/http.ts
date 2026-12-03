import {
  CloudflareError,
  HttpClient,
  HttpStatusError,
  RequestOrigin,
  type HttpResponse,
} from "@mana-app/types";

export const HTML_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8";
export const JSON_ACCEPT = "application/json, text/javascript, */*;q=0.01";
export const IMAGE_ACCEPT = "image/avif,image/webp,image/apng,image/*,*/*;q=0.8";
export const ACCEPT_LANGUAGE = "en-US,en;q=0.9";

const CHALLENGE_PATTERNS: readonly RegExp[] = [
  /Just a moment/i,
  /cf-browser-verification/i,
  /(?:window\.)?_cf_chl_opt\s*=/i,
  /id=["']cf-chl-/i,
  /challenge-error-title/i,
  /challenge-error-text/i,
  /\.open\(\s*["']POST["']\s*,\s*["']\/_v["']\)/,
];

export function challengedUrl(response: HttpResponse, fallback: string): string {
  return response.request?.url || fallback;
}

export function isChallengePage(html: string): boolean {
  const head = html.slice(0, 8192);
  if (CHALLENGE_PATTERNS.some((pattern) => pattern.test(head))) return true;
  return head.includes("pow_nonce") && head.includes("pow_hash");
}

export function isCloudflareChallenge(response: HttpResponse): boolean {
  return (response.headers.get("cf-mitigated") ?? "").toLowerCase() === "challenge";
}

export async function isApiChallenge(response: HttpResponse): Promise<boolean> {
  if (isCloudflareChallenge(response)) return true;
  const type = response.headers.get("content-type") ?? "";
  if (type && !/html/i.test(type)) return false;
  return isChallengePage(await response.text());
}

export function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

export function withDefaults(
  headers: { has(name: string): boolean; set(name: string, value: string): unknown },
  defaults: Record<string, string>,
): void {
  for (const [name, value] of Object.entries(defaults)) {
    if (!headers.has(name)) headers.set(name, value);
  }
}

type ClientOptions = {
  baseUrl: string;
  requests?: number;
  /** Seconds the `requests` are spread across. */
  interval?: number;
  accept?: string;
  headers?: Record<string, string>;
  resolutionUrl?: string;
  json?: boolean;
  maxRetries?: number;
  /** Milliseconds. */
  timeout?: number;
  sendOrigin?: boolean;
  statusValidator?: (status: number) => boolean;
};

export function buildClient(options: ClientOptions): HttpClient {
  const {
    baseUrl,
    requests = 5,
    interval = 1,
    accept = options.json ? JSON_ACCEPT : HTML_ACCEPT,
    headers = {},
    resolutionUrl = baseUrl,
    json = false,
    maxRetries,
    timeout,
    sendOrigin = true,
    statusValidator = isSuccess,
  } = options;

  const client = new HttpClient()
    .setBaseURL(baseUrl)
    .setRateLimit(requests, interval * 1000)
    .addRequestInterceptor((request) => {
      withDefaults(request.headers, {
        ...(sendOrigin ? { origin: baseUrl } : {}),
        referer: `${baseUrl}/`,
        accept,
        "accept-language": ACCEPT_LANGUAGE,
        ...headers,
      });
      return request;
    })
    .addResponseInterceptor(async (response) => {
      if (await isApiChallenge(response)) {
        throw new CloudflareError(challengedUrl(response, resolutionUrl));
      }
      if (!statusValidator(response.status)) throw new HttpStatusError(response);
      return response;
    });

  if (maxRetries !== undefined) client.setRetry(maxRetries);
  if (timeout !== undefined) client.setTimeoutMs(timeout);
  return client;
}

export function imageClient(headers: Record<string, string>): HttpClient {
  return new HttpClient().addRequestInterceptor((request, context) => {
    if (context.origin !== RequestOrigin.General) withDefaults(request.headers, headers);
    return request;
  });
}
