# syntax=docker/dockerfile:1
# stable-diffusion.cpp's sd-server (MIT, https://github.com/leejet/stable-diffusion.cpp) from its
# official CPU release build, for self-artifact's cover pictures (docker-compose.covers.yml).
# x86-64 only: the build picks the best CPU code path (AVX2, AVX-512 …) at run time.
FROM ubuntu:26.04

ARG SD_RELEASE=master-1163-0915ceb
ARG SD_ZIP=sd-master-0915ceb-bin-Linux-Ubuntu-26.04-x86_64.zip
ARG SD_SHA256=03a5a63ac8c13f591bdb11de1fbaa8ab1e2f78434c395accb423bbd1362629e0

RUN apt-get update \
 && apt-get install -y --no-install-recommends libgomp1 ca-certificates curl unzip \
 && curl -fsSL -o /tmp/sd.zip "https://github.com/leejet/stable-diffusion.cpp/releases/download/${SD_RELEASE}/${SD_ZIP}" \
 && echo "${SD_SHA256}  /tmp/sd.zip" | sha256sum -c - \
 && mkdir -p /opt/sd && unzip -q /tmp/sd.zip -d /opt/sd && rm /tmp/sd.zip \
 && apt-get purge -y curl unzip && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

ENV LD_LIBRARY_PATH=/opt/sd
# The Web UI's script and output folders go to /tmp (a tmpfs in the compose file).
WORKDIR /tmp
USER 1000:1000
EXPOSE 1234
ENTRYPOINT ["/opt/sd/sd-server"]
