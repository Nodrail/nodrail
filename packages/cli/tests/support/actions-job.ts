// A GitHub Actions job as `evidence submit` and `outcome submit` see it:
// Actions' OIDC endpoint issuing tokens, the control plane answering in
// turn, and anything else (GitHub's API) answered by `other`.

export type Seen = { url: string; init?: RequestInit };

/** The job's environment for asking Actions for a token. */
export const ACTIONS_ENV = {
  NODRAIL_URL: "https://nodrail.example",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example/token?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "actions-request-token",
};

/**
 * A fetch that issues token `token(n)` for the n-th request to Actions,
 * lets `other` answer what it knows, and answers the rest from `answers`
 * in order (an Error is thrown, as a network failure).
 */
export function actionsFetch(
  answers: (Response | Error)[],
  options: {
    token?: (n: number) => string;
    other?: (url: string) => Response | null;
  } = {},
) {
  const seen: Seen[] = [];
  const queue = [...answers];
  let tokens = 0;
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    seen.push({ url: target, init });
    if (target.startsWith("https://actions.example/")) {
      tokens += 1;
      const value = options.token?.(tokens) ?? "jwt.from.actions";
      return new Response(JSON.stringify({ value }));
    }
    const answered = options.other?.(target);
    if (answered) return answered;
    const next = queue.shift()!;
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { fetcher, seen };
}
