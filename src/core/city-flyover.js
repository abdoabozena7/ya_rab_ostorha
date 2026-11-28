import { CITY_INTEGRITY_V1, roadFrame, roadPointAt, roadProject } from "./geometry.js";

export const CITY_FLYOVER_PROFILE = "cairo-flyover-v2";
export const FLYOVER_WALL = "flyover-wall";

const WALL_WIDTH_M = .44;
const WALL_OFFSET_M = .13;
const LOWER_ROAD_CLEARANCE_M = .2;

export function createRamsesFlyover(roads, cityIntegrity) {
  const road = roads.find(candidate => candidate.id === "clot-bey-avenue");
  if (road?.axis !== "x") throw new Error("The physical Ramses flyover needs the east-west Clot Bey Avenue");
  const deck = {
    id: "ramses-flyover", road, frame: roadFrame(road), min: 38, max: 83,
    rampM: 19.5, riseM: 2.9, halfDeck: road.width / 2 - .35, edgeM: .25,
    guardM: .78,
  };
  if (cityIntegrity === CITY_INTEGRITY_V1) {
    const lower = roads.find(candidate => candidate.id === "ramses-diagonal");
    if (lower?.axis === "diag" && lower.ux > 0 && lower.uz > 0) {
      // The southeast corner is closest to the diagonal. Set back the entire
      // ramp nose, not just its railing, leaving both stretches of rail intact.
      const halfEmbankment = deck.halfDeck + Math.max(deck.edgeM, WALL_OFFSET_M + WALL_WIDTH_M / 2);
      const edge = roadProject(lower, { x: deck.max, z: road.fixed - halfEmbankment });
      deck.max -= Math.max(0, lower.width / 2 + LOWER_ROAD_CLEARANCE_M - edge.leftOffset) / lower.uz;
      deck.lowerRoad = lower;
    }
  }
  return deck;
}

const smooth = u => u * u * (3 - 2 * u);

export function flyoverRiseAt(deck, along) {
  const run = Math.min(along - deck.min, deck.max - along);
  return run <= 0 ? 0 : run >= deck.rampM ? deck.riseM : deck.riseM * smooth(run / deck.rampM);
}

export function addFlyoverHeight(deck, x, z, gradient = null) {
  if (!deck) return 0;
  const { road, frame } = deck;
  // Coordinates use the same +along and +left axes as the driving road.
  const along = x, cross = z - road.fixed;
  if (along <= deck.min || along >= deck.max) return 0;
  const edge = (Math.abs(cross) - deck.halfDeck) / deck.edgeM;
  if (edge >= 1) return 0;
  const rise = flyoverRiseAt(deck, along);
  const weight = edge <= 0 ? 1 : 1 - smooth(edge);
  const height = rise * weight;
  if (gradient) {
    const inward = Math.min(along - deck.min, deck.max - along) / deck.rampM;
    const alongSlope = inward < 1 ? deck.riseM * 6 * inward * (1 - inward) / deck.rampM *
      Math.sign(deck.min + deck.max - 2 * along) * weight : 0;
    const crossSlope = edge > 0 ? -rise * 6 * edge * (1 - edge) * Math.sign(cross) / deck.edgeM : 0;
    gradient.elevationM += height;
    gradient.dhdx += alongSlope * frame.ux - crossSlope * frame.uz;
    gradient.dhdz += alongSlope * frame.uz + crossSlope * frame.ux;
  }
  return height;
}

export function flyoverWalls(deck) {
  if (!deck) return [];
  // Keep the entire curb and both end faces in the City's local contact queries.
  const count = Math.ceil((deck.max - deck.min) / 7.5);
  const length = (deck.max - deck.min) / count;
  return [-1, 1].flatMap(side => Array.from({ length: count }, (_, i) => {
    const along = deck.min + (i + .5) * length;
    const crest = Math.min(along + length / 2, Math.max(along - length / 2, (deck.min + deck.max) / 2));
    const height = deck.guardM + flyoverRiseAt(deck, crest);
    return {
      ...roadPointAt(deck.road, along, side * (deck.halfDeck + WALL_OFFSET_M)),
      id: `${deck.id}-wall-${side < 0 ? "south" : "north"}-${i}`,
      type: "static", kind: FLYOVER_WALL, heading: deck.frame.heading,
      width: WALL_WIDTH_M, length, height, y: 0,
    };
  }));
}

export function flyoverWallHeightAt(deck, x) {
  return flyoverRiseAt(deck, x) + deck.guardM;
}
