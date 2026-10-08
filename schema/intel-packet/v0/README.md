# Intel packet, v0

Format id: `allogaia.intel-packet/0` (NOR-502, ADR-CG-016 R1). An intel packet is one typed claim, signed by the player who sells it. It cites the oracle's attestation of the run the claim came from. Packets carry data, never prose.

The source of truth is `src/intel/packet.ts` and `src/intel/attestation.ts`. Run `npm run schema:gen` to regenerate the JSON Schema files here. The code is stricter than JSON Schema can express. Three rules are enforced in code only: exits must be in order, a packet must use its one canonical spelling, and the signature must verify.

## Fields

| Field | What it holds |
|---|---|
| `format` | `allogaia.intel-packet/0` |
| `season_id` | The game season. Packets expire with it |
| `author_key` | The seller's Ed25519 public key: raw 32 bytes, base64url |
| `attestation_ref` | `sha256` of the oracle's attestation for the run, over its canonical JSON without `sig` |
| `issued_at` | When the seller signed it, in epoch ms |
| `intel_type` | `location`, `event`, `hazard`, `price` or `warning` |
| `body` | Typed by `intel_type` (see below) |
| `colour` | Optional. The only free text: one line, at most 280 UTF-16 units. No control characters, format characters (bidi overrides, zero-width), line separators or lone surrogates |
| `sig` | Ed25519 by `author_key` over the canonical JSON of every other field |

The packet id is `pkt_` followed by the first 26 hex characters of `sha256` over the packet without `sig`. It is content-addressed, and it fits the protocol's packet id.

## Types (provisional until the NOR-544 study)

Each body is pinned to the authored world, so a claim can be checked against what the oracle told the run.

| Type | Body | What attests it in the MVP |
|---|---|---|
| `hazard` | node, time of day, weather, and a hazard claim (class, code, severity) | Encounters the run met, and `query_environment` answers |
| `location` | A node and every exit, each with its travel time in game minutes, sorted by destination | `look` at that node |
| `warning` | Node, time of day, weather, and a risk band | `look`'s risk band for arriving there |
| `event` | Helios day and weather (solar storms are planet-wide) | The conditions the run lived through |
| `price` | An item (material or counter) and a price in credits | Nothing yet. The MVP has no market, so every price claim is `unchecked` |

## Wire format and reading

A packet goes on the wire as its canonical JSON in UTF-8. Keys are sorted at every level, there is no whitespace, and strings and numbers are written as `JSON.stringify` writes them. For this data that is RFC 8785 (JCS). The cap is 4,096 bytes, and every schema-valid packet fits within it (tested).

Each packet has **exactly one valid byte string**. `readPacket` is the only way in, and it checks each step in this order:

1. **Size.** Over the cap is `oversize`, and the input is never decoded.
2. **UTF-8.** Invalid UTF-8, or a lone surrogate, is `not_utf8`.
3. **JSON.** Anything that does not parse is `not_json`, and that includes a byte order mark.
4. **Schema.** A strict object is required. Unknown keys, an unknown type, a key or signature with stray bits, or a bad colour is `invalid_schema`.
5. **Canonical spelling.** Any other spelling is `not_canonical`. That covers whitespace, key order, escapes, `1.0` and duplicate keys.
6. **Signature.** If it does not verify under `author_key`, the result is `bad_signature`.

A failed packet is dropped and logged. The log keeps the reason, the size and a `sha256` of the input, and never the bytes. There is no best-effort parsing. Fuzz tests (`tests/intel/fuzz.test.ts`) check that the reader never throws, accepts every valid packet unchanged, and accepts nothing else.

## Mission attestation

Format id: `allogaia.mission-attestation/0`. This is VITRUVIUS's signed statement of what one resolved run attested. It holds:

* the season, the mission and the seller's packet key
* the outcome tier and when the run resolved
* the DM response log's chain head when the attestation was made
* the run's facts, as typed claims in packet body form (at most 256)

The oracle key signs it. NOR-514 builds it at resolution. The broker holds it and does not send it to buyers, because its facts cover the seller's whole run.

`checkProvenance(packet, attestation, oracleKey)` is the provenance check. A failure here is provenance fraud, and it forfeits the seller's bond (mvp-scope). The possible failures are:

* `attestation_invalid`: the attestation is not well-formed
* `attestation_forged`: the oracle did not sign it
* `ref_mismatch`: the packet cites a different attestation
* `author_mismatch`: the packet was signed under another key
* `season_mismatch`: the packet names another season
* `issued_before_resolution`: the packet is dated before the run resolved

When provenance passes, the check also returns the **own-run match**:

* `match`: the run attested exactly this claim.
* `mismatch`: the run attested something else on the same subject. Examples are another severity for the same hazard at the same place and time, or fewer exits than `look` showed.
* `unchecked`: the run attested nothing on this subject.

The own-run match is a passport signal, not a verdict. Lying is legal, and the market judges.

## Why JSON, JCS and Ed25519, not Protobuf or FlatBuffers

ADR-CG-016 left the choice to NOR-502.

* **Neither binary format has a canonical encoding.** Protobuf says plainly that its serialisation is not canonical (field order, unknown fields, default values, map order). FlatBuffers has no canonical form either. Signing either of them needs a canonical form defined on top, so neither saves that work.
* **One schema language across the stack.** The protocol is already zod, and it publishes JSON Schema. Packets use the same: one parser, no code generation, no new dependency.
* **Size does not matter here.** A packet is a few hundred bytes of typed fields. The cap exists to drop junk early, not to fit a channel.
* **Ed25519** is deterministic and has small keys and signatures. It is built into Node and into browsers through WebCrypto, so a client (NOR-525) or a peer relay (NOR-527) can verify the same bytes.

**Revisit** if packets ever need to be stored on-chain (NOR-522, NOR-529). A compact canonical binary form would then pay for itself. Deterministic CBOR (RFC 8949 §4.2) is the first candidate.

## Left to later issues

* ~~Broker policy (NOR-503)~~ **Decided in `src/broker/README.md`:** `issued_at` more than 60 s ahead is refused; one listing per run, type and hazard class; the market closes with the season; `unchecked` claims are refused and `mismatch` claims are listed and flagged.
* ~~Building the attestation (NOR-514)~~ **Done:** `src/debrief/README.md` lists what each fact type comes from. Event facts are the weather on the days the run arrived somewhere.
* The passport fields built from these checks (NOR-507).
* Reading `colour` through the quarantined reader (NOR-505).
