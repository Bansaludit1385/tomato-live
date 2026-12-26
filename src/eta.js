import { travelSeconds } from './geo.js';
const PREP_SECONDS = 15 * 60;

/** order: {status, pickup, drop, accepted_at}. rider: {lat,lng} or null. */
export function etaSeconds(order, rider) {
  if (order.status === 'DELIVERED') return 0;
  if (order.status === 'CANCELLED') return null;
  if (order.status === 'PICKED_UP') return travelSeconds(rider || order.pickup, order.drop);
  const elapsed = order.accepted_at ? (Date.now() - Date.parse(order.accepted_at)) / 1000 : 0;
  const prep = order.status === 'READY' ? 0 : Math.max(60, PREP_SECONDS - elapsed);
  const toRestaurant = rider ? travelSeconds(rider, order.pickup) : 5 * 60;
  return Math.round(Math.max(prep, toRestaurant) + travelSeconds(order.pickup, order.drop));
}
