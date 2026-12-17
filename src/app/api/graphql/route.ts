import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLError,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  Kind,
  coerceInputValue,
  graphql,
  parse,
  validate,
  valueFromAST,
  NoSchemaIntrospectionCustomRule,
  specifiedRules,
  type DefinitionNode,
  type FragmentDefinitionNode,
  type SelectionSetNode,
  type ValueNode,
} from "graphql";
import { NextRequest, NextResponse } from "next/server";

import {
  enforcePersistedQueryAllowlist,
  getPersistedQueryAllowlist,
  isPersistedQueryModeEnabled,
  requireMaintainerSession,
} from "@/lib/api-auth";
import {
  buildRateLimitHeaders,
  checkRateLimit,
  extractClientIp,
} from "@/lib/rate-limit";
import { getDashboardStats, getContributorsPaginated } from "@/lib/registrations";
import type { ContributorRow, DashboardStats } from "@/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_QUERY_BYTES = 16_384;
const MAX_QUERY_DEPTH = 5;
const MAX_QUERY_FIELDS = 100;
const MAX_QUERY_COST = 2_500;
const MAX_CONTRIBUTORS = 100;
const DEFAULT_CONTRIBUTORS = 25;
const MAX_REQUESTS_PER_MINUTE = 120;

const VERIFICATION_STATUSES = ["verified", "unverified", "banned"] as const;
type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

const verificationStatusEnum = new GraphQLEnumType({
  name: "VerificationStatus",
  values: {
    VERIFIED: { value: "verified" },
    UNVERIFIED: { value: "unverified" },
    BANNED: { value: "banned" },
  },
});

const contributorType = new GraphQLObjectType<ContributorRow>({
  name: "Contributor",
  fields: {
    githubUsername: { type: new GraphQLNonNull(GraphQLString) },
    stellarAddress: { type: new GraphQLNonNull(GraphQLString) },
    trustlineReady: { type: new GraphQLNonNull(GraphQLBoolean) },
    trustlineAuthorized: { type: new GraphQLNonNull(GraphQLBoolean) },
    verified: { type: new GraphQLNonNull(GraphQLBoolean) },
    funded: { type: new GraphQLNonNull(GraphQLBoolean) },
    xlmBalance: { type: new GraphQLNonNull(GraphQLString) },
    spendableXlmBalance: { type: new GraphQLNonNull(GraphQLString) },
    usdcBalance: { type: new GraphQLNonNull(GraphQLString) },
    lastCheckedAt: { type: GraphQLString },
    horizonLatencyMs: { type: GraphQLInt },
    readiness: { type: new GraphQLNonNull(GraphQLString) },
    banned: { type: new GraphQLNonNull(GraphQLBoolean) },
  },
});

const contributorPageType = new GraphQLObjectType({
  name: "ContributorPage",
  fields: {
    nodes: {
      type: new GraphQLNonNull(new GraphQLList(contributorType)),
      resolve: (page: Awaited<ReturnType<typeof getContributorsPaginated>>) =>
        page.contributors,
    },
    hasMore: {
      type: new GraphQLNonNull(GraphQLBoolean),
    },
    nextCursor: { type: GraphQLString },
  },
});

const statsType = new GraphQLObjectType<DashboardStats>({
  name: "DashboardStats",
  fields: {
    totalContributors: { type: new GraphQLNonNull(GraphQLInt) },
    readyCount: { type: new GraphQLNonNull(GraphQLInt) },
    readyPercent: { type: new GraphQLNonNull(GraphQLInt) },
  },
});

const queryType = new GraphQLObjectType({
  name: "Query",
  fields: {
    stats: {
      type: new GraphQLNonNull(statsType),
      resolve: () => getDashboardStats(),
    },
    contributors: {
      type: contributorPageType,
      args: {
        first: { type: GraphQLInt, defaultValue: DEFAULT_CONTRIBUTORS },
        after: { type: GraphQLString },
        verificationStatus: { type: verificationStatusEnum },
      },
      resolve: async (
        _source,
        args: { first?: number; after?: string; verificationStatus?: VerificationStatus },
        context: { isMaintainer: boolean }
      ) => {
        if (!context.isMaintainer) {
          throw new GraphQLError("Forbidden", {
            extensions: { code: "FORBIDDEN" },
          });
        }
        if (args.after) {
          const { invalidCursor } = await import("@/lib/cursor-pagination").then(
            (m) => m.validatePaginationOptions({ cursor: args.after })
          );
          if (invalidCursor) {
            const { buildInvalidCursorError } = await import(
              "@/lib/cursor-pagination"
            );
            const body = buildInvalidCursorError();
            throw new GraphQLError(body.message, {
              extensions: {
                code: body.code,
                remediation: body.remediation,
              },
            });
          }
        }
        return getContributorsPaginated(args.after, args.first, args.verificationStatus);
      },
    },
  },
});

const schema = new GraphQLSchema({ query: queryType });

/**
 * Coerce the `contributors(first:)` argument into a bounded integer page size.
 *
 * `valueFromAST` is only safe for inline literals: for a `Variable` node it
 * returns the raw JSON value out of `variables` *without* coercing it to the
 * argument's declared type, so a String, Boolean, object, or fractional value
 * slipped past the range check below and poisoned the cost multiplier with
 * `NaN` (`NaN > MAX_QUERY_COST` is false, so the cost limit was silently
 * skipped). Variables are therefore coerced with `coerceInputValue` against
 * `GraphQLInt` — exactly what execution does — and anything that still is not a
 * finite whole number inside `[1, MAX_CONTRIBUTORS]` is rejected with a
 * client-facing message before the resolver can run.
 *
 * @returns the validated limit, or an `error` describing why it is invalid.
 */
function resolveContributorsLimit(
  valueNode: ValueNode | undefined,
  variables: Record<string, unknown>
): ContributorsLimit {
  const rangeMessage = `contributors.first must be an Int between 1 and ${MAX_CONTRIBUTORS}`;

  // Missing argument, explicit null, or an omitted optional variable all fall
  // back to the schema default rather than producing a NaN multiplier.
  if (!valueNode || valueNode.kind === Kind.NULL) {
    return { ok: true, limit: DEFAULT_CONTRIBUTORS };
  }

  let raw: unknown;

  if (valueNode.kind === Kind.VARIABLE) {
    const variableName = valueNode.name.value;
    if (!(variableName in variables)) {
      // Absent optional variable: the argument default applies.
      return { ok: true, limit: DEFAULT_CONTRIBUTORS };
    }
    // `coerceInputValue` throws on the first problem unless it is handed an
    // `onError` collector, and the coercion message ("Int cannot represent
    // non-integer value: ...") is what makes the 400 actionable.
    const coercionErrors: GraphQLError[] = [];
    const coerced = coerceInputValue(
      variables[variableName],
      GraphQLInt,
      (_path, _invalidValue, error) => {
        coercionErrors.push(error);
      }
    );
    if (coercionErrors.length > 0) {
      return {
        ok: false,
        error: `${rangeMessage} — $${variableName} is invalid: ${coercionErrors[0].message}`,
      };
    }
    raw = coerced;
  } else {
    raw = valueFromAST(valueNode, GraphQLInt);
    if (raw === undefined) {
      return { ok: false, error: rangeMessage };
    }
  }

  if (raw === null) return { ok: true, limit: DEFAULT_CONTRIBUTORS };
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { ok: false, error: rangeMessage };
  }

  const limit = Math.floor(raw);
  if (limit !== raw || limit < 1 || limit > MAX_CONTRIBUTORS) {
    return { ok: false, error: rangeMessage };
  }

  return { ok: true, limit };
}

type ContributorsLimit =
  | { ok: true; limit: number }
  | { ok: false; error: string };

/**
 * Validate the `contributors(verificationStatus:)` argument.
 *
 * The enum type already rejects unknown literals during validation, but a
 * variable can carry an arbitrary JSON value that only fails at execution
 * time. We coerce variables against the enum here so the cost walk can reject
 * malformed filters with a stable, actionable message before the resolver
 * runs — and so an empty string never reaches the database layer.
 */
function resolveVerificationStatus(
  valueNode: ValueNode | undefined,
  variables: Record<string, unknown>
): VerificationStatusResult {
  const rangeMessage = `contributors.verificationStatus must be one of ${VERIFICATION_STATUSES.join(", ")}`;

  if (!valueNode || valueNode.kind === Kind.NULL) {
    return { ok: true, status: undefined };
  }

  let raw: unknown;

  if (valueNode.kind === Kind.VARIABLE) {
    const variableName = valueNode.name.value;
    if (!(variableName in variables)) {
      return { ok: true, status: undefined };
    }
    const coercionErrors: GraphQLError[] = [];
    const coerced = coerceInputValue(
      variables[variableName],
      verificationStatusEnum,
      (_path, _invalidValue, error) => {
        coercionErrors.push(error);
      }
    );
    if (coercionErrors.length > 0) {
      return {
        ok: false,
        error: `${rangeMessage} — $${variableName} is invalid: ${coercionErrors[0].message}`,
      };
    }
    raw = coerced;
  } else {
    raw = valueFromAST(valueNode, verificationStatusEnum);
    if (raw === undefined) {
      return { ok: false, error: rangeMessage };
    }
  }

  if (raw === null) return { ok: true, status: undefined };
  if (
    typeof raw !== "string" ||
    !(VERIFICATION_STATUSES as readonly string[]).includes(raw)
  ) {
    return { ok: false, error: rangeMessage };
  }

  return { ok: true, status: raw as VerificationStatus };
}

type VerificationStatusResult =
  | { ok: true; status: VerificationStatus | undefined }
  | { ok: false; error: string };

/**
 * Compute the maximum selection-set depth of a parsed document.
 *
 * Fragments are followed so a deeply nested fragment cannot bypass the depth
 * limit; a visited-fragment set guards against cyclic spreads.
 */
function computeQueryDepth(
  selectionSet: SelectionSetNode,
  fragments: Map<string, FragmentDefinitionNode>,
  visited: Set<string> = new Set()
): number {
  let maxDepth = 0;
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      const childDepth = selection.selectionSet
        ? computeQueryDepth(selection.selectionSet, fragments, visited)
        : 0;
      maxDepth = Math.max(maxDepth, 1 + childDepth);
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      maxDepth = Math.max(
        maxDepth,
        computeQueryDepth(selection.selectionSet, fragments, visited)
      );
    } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
      const name = selection.name.value;
      if (visited.has(name)) continue;
      const fragment = fragments.get(name);
      if (!fragment) continue;
      visited.add(name);
      maxDepth = Math.max(
        maxDepth,
        computeQueryDepth(fragment.selectionSet, fragments, visited)
      );
      visited.delete(name);
    }
  }
  return maxDepth;
}

/**
 * Count the total number of field selections in a document, following
 * fragments, so the field-count budget cannot be bypassed via spreads.
 */
function countQueryFields(
  selectionSet: SelectionSetNode,
  fragments: Map<string, FragmentDefinitionNode>,
  visited: Set<string> = new Set()
): number {
  let count = 0;
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      count += 1;
      if (selection.selectionSet) {
        count += countQueryFields(selection.selectionSet, fragments, visited);
      }
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      count += countQueryFields(selection.selectionSet, fragments, visited);
    } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
      const name = selection.name.value;
      if (visited.has(name)) continue;
      const fragment = fragments.get(name);
      if (!fragment) continue;
      visited.add(name);
      count += countQueryFields(fragment.selectionSet, fragments, visited);
      visited.delete(name);
    }
  }
  return count;
}

/**
 * Estimate the execution cost of a document by weighting each field and
 * multiplying `contributors` by its requested page size.
 */
function estimateQueryCost(
  selectionSet: SelectionSetNode,
  fragments: Map<string, FragmentDefinitionNode>,
  variables: Record<string, unknown>,
  visited: Set<string> = new Set()
): number {
  let cost = 0;
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      cost += 1;
      if (selection.name.value === "contributors") {
        const firstArg = selection.arguments?.find((a) => a.name.value === "first");
        const limit = resolveContributorsLimit(firstArg?.value, variables);
        if (limit.ok) {
          cost += limit.limit;
        }
      }
      if (selection.selectionSet) {
        cost += estimateQueryCost(selection.selectionSet, fragments, variables, visited);
      }
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      cost += estimateQueryCost(selection.selectionSet, fragments, variables, visited);
    } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
      const name = selection.name.value;
      if (visited.has(name)) continue;
      const fragment = fragments.get(name);
      if (!fragment) continue;
      visited.add(name);
      cost += estimateQueryCost(fragment.selectionSet, fragments, variables, visited);
      visited.delete(name);
    }
  }
  return cost;
}

function jsonError(
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>
): NextResponse {
  return NextResponse.json(
    { errors: [{ message, extensions: { code, ...extra } }] },
    { status }
  );
}

export async function POST(request: NextRequest) {
  const session = await requireMaintainerSession();
  if (!session.ok) {
    return jsonError(401, "UNAUTHORIZED", "Maintainer session required");
  }

  const ip = extractClientIp(request);
  const rateLimit = checkRateLimit(`graphql:${ip}`, MAX_REQUESTS_PER_MINUTE);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { errors: [{ message: "Too many requests", extensions: { code: "RATE_LIMITED" } }] },
      { status: 429, headers: buildRateLimitHeaders(rateLimit) }
    );
  }

  let body: { query?: unknown; variables?: unknown; operationName?: unknown };
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "INVALID_JSON", "Request body must be valid JSON");
  }

  const query = typeof body.query === "string" ? body.query : "";
  const variables =
    body.variables && typeof body.variables === "object" && !Array.isArray(body.variables)
      ? (body.variables as Record<string, unknown>)
      : {};
  const operationName = typeof body.operationName === "string" ? body.operationName : undefined;

  if (query.length === 0) {
    return jsonError(400, "QUERY_REQUIRED", "A GraphQL query is required");
  }

  const queryBytes = Buffer.byteLength(query, "utf8");
  if (queryBytes > MAX_QUERY_BYTES) {
    return jsonError(
      413,
      "QUERY_TOO_LARGE",
      `Query exceeds the ${MAX_QUERY_BYTES} byte limit`,
      { maxBytes: MAX_QUERY_BYTES, actualBytes: queryBytes }
    );
  }

  if (isPersistedQueryModeEnabled()) {
    const allowlist = getPersistedQueryAllowlist();
    const hash = request.headers.get("x-persisted-query-hash") ?? "";
    const enforcement = enforcePersistedQueryAllowlist(hash, allowlist);
    if (!enforcement.ok) {
      return jsonError(403, enforcement.code, enforcement.message);
    }
  }

  let document;
  try {
    document = parse(query);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid GraphQL query";
    return jsonError(400, "GRAPHQL_PARSE_ERROR", message);
  }

  const validationErrors = validate(schema, document, [
    ...specifiedRules,
    NoSchemaIntrospectionCustomRule,
  ]);
  if (validationErrors.length > 0) {
    return jsonError(400, "GRAPHQL_VALIDATION_ERROR", validationErrors[0].message);
  }

  const fragments = new Map<string, FragmentDefinitionNode>();
  let operationSelectionSet: SelectionSetNode | undefined;
  for (const definition of document.definitions as readonly DefinitionNode[]) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(definition.name.value, definition);
    } else if (definition.kind === Kind.OPERATION_DEFINITION) {
      if (!operationName || definition.name?.value === operationName) {
        operationSelectionSet = definition.selectionSet;
      }
    }
  }

  if (!operationSelectionSet) {
    return jsonError(400, "OPERATION_NOT_FOUND", "No matching GraphQL operation found");
  }

  const depth = computeQueryDepth(operationSelectionSet, fragments);
  if (depth > MAX_QUERY_DEPTH) {
    return jsonError(
      400,
      "QUERY_TOO_DEEP",
      `Query depth ${depth} exceeds the maximum depth of ${MAX_QUERY_DEPTH}`,
      { maxDepth: MAX_QUERY_DEPTH, actualDepth: depth }
    );
  }

  const fieldCount = countQueryFields(operationSelectionSet, fragments);
  if (fieldCount > MAX_QUERY_FIELDS) {
    return jsonError(
      400,
      "QUERY_TOO_COMPLEX",
      `Query selects ${fieldCount} fields, exceeding the maximum of ${MAX_QUERY_FIELDS}`,
      { maxFields: MAX_QUERY_FIELDS, actualFields: fieldCount }
    );
  }

  const cost = estimateQueryCost(operationSelectionSet, fragments, variables);
  if (cost > MAX_QUERY_COST) {
    return jsonError(
      400,
      "QUERY_TOO_COSTLY",
      `Query cost ${cost} exceeds the maximum cost of ${MAX_QUERY_COST}`,
      { maxCost: MAX_QUERY_COST, actualCost: cost }
    );
  }

  const result = await graphql({
    schema,
    source: query,
    variableValues: variables,
    operationName,
    contextValue: { isMaintainer: true },
  });

  return NextResponse.json(result, {
    status: result.errors && result.errors.length > 0 ? 400 : 200,
  });
}
