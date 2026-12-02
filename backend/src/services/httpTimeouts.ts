/*
| The HTTP server's timeouts. Passed to http.createServer, which throws at
| startup if the combination is invalid (headersTimeout must not exceed
| requestTimeout).
|
| requestTimeout is the time allowed to receive a whole request, body
| included. A 10 MB document over slow mobile data takes minutes, so it is
| 5 minutes. keepAliveTimeout is above the usual 60 second idle timeout of
| a proxy or load balancer in front, so the proxy closes first.
*/
export const serverTimeouts = {
  requestTimeout: 300000,
  headersTimeout: 60000,
  keepAliveTimeout: 65000,
} as const;
