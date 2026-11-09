# Waypoint's Python sandbox: the container model-authored code runs in.
#
# Containment lives in docker-compose.yml (read-only rootfs, tmpfs workdir,
# no capabilities, internal-only network, memory/CPU/pids ceilings); this file
# is deliberately uninteresting. No pip, no apt: every package added here is a
# package untrusted code could reach, and the tool's contract is stdlib-only.
FROM python:3.12-slim

COPY runner.py /runner.py

# Unprivileged uid for the runner AND its children. The scripts execute as
# children of this process, so they inherit the identity.
RUN useradd --system --uid 10001 --no-create-home sandbox

# No bytecode: the rootfs is read-only in compose, and writing .pyc would
# fail noisily on every import.
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

USER 10001:10001

EXPOSE 3988

CMD ["python3", "/runner.py"]
