# 44 — Workflow liveplay sem publish automático de Actions (F1.4/F2)

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar. Contexto:
plano `~/projects/specs/media-stack/pipeline-rollout-plan.md` rev.6 e
contrato `pipeline-publish-contract.md` 3.5. Nesta worktree/branch
`feat/pipeline-workflow-policy` do liveplay:
- `.github/workflows/release.yml` ainda publica imagem em push de tag
  (`release.yml:18-20,112,199,229-231`); transforme em referência histórica
  desligada (`workflow_dispatch`/`if: false` equivalente ao nervature/AniDeck),
  sem push implícito de `latest`/tags mutáveis, apontando o caminho canônico
  da pipeline do hub (`GHCR_TOKEN` via pipeline; common=local; latest promovida
  separada pós-smoke);
- `README.md`/docs de release ainda incentivam `scripts/release.sh`/workflow
  como caminho de publish; atualize para referência histórica + pipeline,
  mantendo instruções locais de dev/build;
- testes de workflow (`test/test_release_workflow.py` etc.) atualizados para
  pinar que não há publish automático em tag/push; rode a suíte relevante e
  commite caminhos explícitos na branch; sem push/merge/deploy/publicar.
BAN-LIST: `git add -A`, `/opt/stacks`, segredos, publicar release real.
