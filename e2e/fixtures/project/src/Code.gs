function buildRoadmap(sheet) {
  const teams = readTeams(sheet);
  return teams.map((t) => t.name);
}
