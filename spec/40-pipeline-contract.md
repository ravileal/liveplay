# 40 — Contrato de versão/health/smoke do player para a pipeline (F1.4)

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar. Contexto
normativo: `/home/ravi/projects/specs/media-stack/pipeline-rollout-plan.md`
(revisão 6) e `/home/ravi/projects/specs/media-stack/pipeline-publish-contract.md`
(seção 3.5). Nesta worktree/branch `feat/pipeline-contract` do repo liveplay:
- resolver divergência de versão `VERSION` (0.6.17) ×
  `packages/player-ui/package.json` (0.6.13) que quebra gate, com fonte única
  e teste que falha se divergirem;
- `/api/health` (e header/contrato) deve expor versão e `contract` coerentes
  com a release, com verificação negativa de contrato/health;
- adicionar/ajustar smoke test do player com ffmpeg externo cobrindo
  thumb/HLS e lifecycle/throttle, reaproveitando o harness atual sem
  publicar nada;
- workflow de release: alinhar política comum=local, publish só release/pré-release
  e promoção separada de `latest` após smoke; não ativar Actions como deploy;
- rodar suíte relevante e reportar números. Não fazer push/merge/deploy;
  commitar caminhos explícitos na branch. BAN-LIST: `git add -A`,
  `/opt/stacks`, secrets em argv/URL/log, publicar release real.
