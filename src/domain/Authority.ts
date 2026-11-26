// The authority model (spec section 4). Authorities form a graph: a worker can
// sit under a country, state, county, city, district, board, union and client
// at once, so an authority may have several parents.

import { Schema } from "effect";

export const AuthorityType = Schema.Literal(
  "supranational",
  "national",
  "subnational_1",
  "subnational_2",
  "municipal",
  "special_district",
  "regulator",
  "licensing_board",
  "accreditation_body",
  "union_cba",
  "client",
  "employer",
);
export type AuthorityType = typeof AuthorityType.Type;

export const GEOGRAPHIC: ReadonlySet<AuthorityType> = new Set([
  "supranational",
  "national",
  "subnational_1",
  "subnational_2",
  "municipal",
  "special_district",
]);

export const BoundaryVersion = Schema.Struct({
  effective_from: Schema.String,
  effective_to: Schema.optional(Schema.String),
  /** Reference into the boundary data provider (open decision 17.3). */
  geometry_ref: Schema.String,
  provider: Schema.String,
});

export const Authority = Schema.Struct({
  authority_id: Schema.String,
  type: AuthorityType,
  name: Schema.String,
  name_local: Schema.optional(Schema.String),
  parent_ids: Schema.Array(Schema.String),
  iso_codes: Schema.optional(Schema.Struct({ alpha2: Schema.optional(Schema.String), subdivision: Schema.optional(Schema.String) })),
  languages: Schema.Array(Schema.String),
  time_zones: Schema.Array(Schema.String),
  business_day_calendar_id: Schema.optional(Schema.String),
  effective_from: Schema.String,
  effective_to: Schema.optional(Schema.String),
  layer: Schema.Literal("public", "licensed", "partner", "tenant"),
  owner_tenant_id: Schema.optional(Schema.String),
  boundaries: Schema.optional(Schema.Array(BoundaryVersion)),
  /** Non-geographic authorities: who they apply to, as a predicate (GCL-AUT-03). */
  scope: Schema.optional(Schema.Unknown),
});
export type Authority = typeof Authority.Type;
