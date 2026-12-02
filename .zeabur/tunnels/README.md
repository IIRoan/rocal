# Solace tunnel

The Solace tunnel connector and its origin routing are application configuration in this repository. Flux deploys the [Solace overlay](solace/) from the root Kustomization; administrators apply its Service and network policies from [prerequisites](../prerequisites/networking/).

The platform tunnel, shared Gateway, other projects' routes, public DNS and worker firewall configuration live in the private [IIRoan/zeabur](https://github.com/IIRoan/zeabur) repository. Tunnel credentials remain in Kubernetes Secrets and the operator recovery store.

The Solace connector sends website requests to the local website listener and other HTTPS requests to the private TLS listener. Frontend replicas have stable pod DNS names, and Traefik checks their readiness before routing traffic. Zeabur builds the frontend; the release controller deploys it after both backend rollouts at the same revision.

After changes, verify the website, API, mail discovery, JMAP and both MX STARTTLS endpoints. Retain the previous tunnel ConfigMap until the rollout is healthy.
