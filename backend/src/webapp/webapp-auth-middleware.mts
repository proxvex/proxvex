import type { Request, Response, NextFunction } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { OidcConfig } from "./webapp-oidc.mjs";
import { createLogger } from "../logger/index.mjs";

const logger = createLogger("auth");

// Zitadel role claim key prefix (project-specific: urn:zitadel:iam:org:project:{id}:roles)
const ZITADEL_ROLES_CLAIM_PREFIX = "urn:zitadel:iam:org:project:";

// Paths that are always public (no auth required)
const PUBLIC_PATHS = [
  "/api/auth/config",
  "/api/auth/login",
  "/api/auth/callback",
  "/api/validate",
  "/api/version",
];

// Endpoints a token with only the stack-refresh role may call. Both answer
// with targets and hashes only, never with stack values.
const STACK_REFRESH_PATH = /^\/api\/stack\/[^/]+\/(refresh-preview|refresh)$/;

export type JwtAccessDecision =
  | { allow: true }
  | { allow: false; error: string };

/**
 * True when the JWT carries `role` in one of Zitadel's project role claims:
 * urn:zitadel:iam:org:project:roles (authorization_code flow) or
 * urn:zitadel:iam:org:project:{projectId}:roles (client_credentials flow).
 */
export function hasProjectRole(
  payload: Record<string, unknown>,
  role: string,
): boolean {
  for (const [key, value] of Object.entries(payload)) {
    if (
      key.startsWith(ZITADEL_ROLES_CLAIM_PREFIX) &&
      key.endsWith(":roles") &&
      value &&
      typeof value === "object" &&
      role in (value as Record<string, unknown>)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Decides what a verified JWT may do.
 * - With the required role (or when none is configured): everything.
 * - With only the stack-refresh role: POST to the stack-refresh endpoints,
 *   nothing else. This also holds when no required role is configured, so a
 *   scoped machine user never gets full access by accident.
 */
export function decideJwtAccess(
  payload: Record<string, unknown>,
  oidcConfig: Pick<OidcConfig, "requiredRole" | "stackRefreshRole">,
  method: string,
  fullPath: string,
): JwtAccessDecision {
  const { requiredRole, stackRefreshRole } = oidcConfig;
  const hasRequired = requiredRole
    ? hasProjectRole(payload, requiredRole)
    : false;
  if (hasRequired) return { allow: true };

  if (stackRefreshRole && hasProjectRole(payload, stackRefreshRole)) {
    if (method === "POST" && STACK_REFRESH_PATH.test(fullPath)) {
      return { allow: true };
    }
    return {
      allow: false,
      error: `Role '${stackRefreshRole}' only allows POST /api/stack/:id/refresh-preview and /refresh`,
    };
  }

  if (!requiredRole) return { allow: true };
  return { allow: false, error: `Required role: '${requiredRole}'` };
}

interface AuthSession {
  authenticated?: boolean;
  oidcReturnTo?: string;
}

/**
 * Create auth middleware.
 * - If OIDC is configured: checks session cookie or JWT Bearer token
 * - If OIDC is not configured: returns null (no auth)
 */
export function createAuthMiddleware(
  oidcConfig?: OidcConfig | null,
): ((req: Request, res: Response, next: NextFunction) => void) | null {
  if (!oidcConfig) {
    return null;
  }

  // Create JWKS fetcher for JWT validation (cached)
  const jwksUri = oidcConfig.config.serverMetadata().jwks_uri;
  const jwksUrl = new URL(jwksUri ?? `${oidcConfig.issuerUrl}/oauth/v2/keys`);
  const jwks = createRemoteJWKSet(jwksUrl);

  return async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    // Skip auth for public paths
    if (PUBLIC_PATHS.some((p) => req.path === p)) {
      next();
      return;
    }

    // 1. Check session cookie (browser login)
    const sess = req.session as AuthSession | undefined;
    if (sess?.authenticated) {
      next();
      return;
    }

    // 2. Check JWT Bearer token (CLI / Machine User)
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      const token = authHeader.slice(7);
      try {
        const { payload } = await jwtVerify(token, jwks, {
          issuer: oidcConfig.issuerUrl,
        });

        const decision = decideJwtAccess(
          payload,
          oidcConfig,
          req.method,
          req.baseUrl + req.path,
        );
        if (decision.allow === false) {
          logger.warn(
            `[auth] JWT denied for sub=${payload.sub}: ${decision.error}`,
          );
          res.status(403).json({ error: decision.error });
          return;
        }

        next();
        return;
      } catch (err) {
        logger.warn("[auth] JWT validation failed", {
          error: err instanceof Error ? err.message : err,
        });
        res.status(401).json({ error: "Invalid token" });
        return;
      }
    }

    // No valid auth found. For browser-driven navigation (HTML accept,
    // GET request) redirect to /api/auth/login so the user lands in the
    // OIDC flow instead of getting a raw JSON 401. This matters for the
    // log-viewer (/logs/<ve>/<vmId>) and any future HTML routes that
    // sit under the auth middleware — they're typically reached via a
    // Proxmox-notes link click, and a 401 JSON in the browser would be
    // a dead-end. Record the original URL so the callback can land the
    // user where they wanted to go.
    const acceptsHtml =
      typeof req.headers.accept === "string" && req.headers.accept.includes("text/html");
    if (req.method === "GET" && acceptsHtml) {
      if (sess) {
        sess.oidcReturnTo = req.originalUrl;
      }
      res.redirect(302, "/api/auth/login");
      return;
    }
    res.status(401).json({ error: "Authentication required" });
  };
}
