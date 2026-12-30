const express = require("express");

// JSON request-body limits (small-fixes item 12).
//
// Every route keeps express.json()'s 100 KB default except the few whose
// bodies are legitimately large. One middleware picks the parser per request,
// so the larger limit really applies: a global express.json() mounted first
// would 413 the request before any route-level parser ran.
//
// Sizes measured from realistic payloads (20 real champion ids per draft):
//   account export (/me/import)   ~330 B/draft, ~480 B/draft with lanes
//                                  -> 5,000 drafts ~ 2.4 MB
//   canvas JSON import            ~300 B/draft -> 5,000 drafts ~ 1.5 MB
//   draft-positions bulk save     ~140 B/draft -> 5,000 drafts ~ 0.7 MB
// 10 MB covers ~20,000 drafts for an import; 2 MB ~14,000 positions.
const KB = 1024;
const MB = 1024 * KB;
const DEFAULT_JSON_LIMIT = 100 * KB;
const IMPORT_JSON_LIMIT = 10 * MB;
const BULK_POSITIONS_JSON_LIMIT = 2 * MB;

// Matched against req.path (no query string). Express routing is
// case-insensitive, allows one trailing slash, and routes an extra slash right
// after a router's mount path (/api/users//me/import) to the same handler, so
// these patterns allow all three.
const LARGE_BODY_ROUTES = [
  {
    method: "POST",
    // /api/users/me/import and /api/users/me/import/canvas/:canvasId
    pattern: /^\/api\/users\/\/?me\/import(?:\/canvas\/[^/]+)?\/?$/i,
    limit: IMPORT_JSON_LIMIT,
    tooLarge: "Import too large",
  },
  {
    method: "PUT",
    pattern: /^\/api\/canvas\/\/?[^/]+\/draft-positions\/?$/i,
    limit: BULK_POSITIONS_JSON_LIMIT,
    tooLarge: "Request body too large",
  },
];

const DEFAULT_ROUTE = {
  limit: DEFAULT_JSON_LIMIT,
  tooLarge: "Request body too large",
};

const parsers = new Map();
function parserFor(limit) {
  if (!parsers.has(limit)) parsers.set(limit, express.json({ limit }));
  return parsers.get(limit);
}

function routeFor(req) {
  return (
    LARGE_BODY_ROUTES.find(
      (route) => route.method === req.method && route.pattern.test(req.path),
    ) ?? DEFAULT_ROUTE
  );
}

function formatLimit(limit) {
  return limit >= MB ? `${limit / MB} MB` : `${limit / KB} KB`;
}

function jsonBody(req, res, next) {
  parserFor(routeFor(req).limit)(req, res, next);
}

// body-parser passes an over-limit body to next(err) with type
// "entity.too.large"; Express would answer with an HTML page the frontend
// can only show as "API error: 413". Answer with a JSON error instead.
function jsonBodyTooLarge(err, req, res, next) {
  if (err?.type !== "entity.too.large") return next(err);
  const route = routeFor(req);
  return res
    .status(413)
    .json({ error: `${route.tooLarge} (max ${formatLimit(route.limit)})` });
}

function installJsonBodyParsing(app) {
  app.use(jsonBody);
  app.use(jsonBodyTooLarge);
}

module.exports = {
  installJsonBodyParsing,
  DEFAULT_JSON_LIMIT,
  IMPORT_JSON_LIMIT,
  BULK_POSITIONS_JSON_LIMIT,
};
