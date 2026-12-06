import { defineRailway, github, project, service } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "autoatento-backend";
export default defineRailway(() => {
  const autoatentoBackend = service("autoatento-backend", {
    source: github("LucaCRM204/autoatento-backend", { branch: "main", checkSuites: false }),
    build: { buildEnvironment: "V3", builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    start: "npm start",
    healthcheck: "/api/health",
    healthcheckTimeout: 120,
    replicas: { "us-east4-eqdc4a": 1 },
    // Reinicio: el railway.json anterior pedía ON_FAILURE con 10 reintentos, que es
    // el default de Railway, así que no hace falta declararlo (Railway lo guarda como null).
  });

  return project("invigorating-analysis", {
    variables: { managed: false },
    resources: [autoatentoBackend],
  });
});
