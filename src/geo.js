export function distanceKm(a, b) {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
// Straight line x 1.3 road factor at 25 km/h city speed.
export const travelSeconds = (a, b) => Math.round((distanceKm(a, b) * 1.3 / 25) * 3600);
