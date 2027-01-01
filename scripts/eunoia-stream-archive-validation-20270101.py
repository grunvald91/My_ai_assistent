#!/usr/bin/env python3
"""Read-only streamed archive inventory. Never materialize application code or disclose file names."""
import json,sys,tarfile
from pathlib import PurePosixPath
def main():
    counters={"entries":0,"regular_files":0,"symlinks":0,"hardlinks":0,"other":0,"eunoia_app_entries":0,"eunoia_data_entries":0,"docker_volume_entries":0,"dsh_entries":0,"unsafe_link_metadata":0}
    seen=set()
    with tarfile.open(fileobj=sys.stdin.buffer,mode="r|gz") as tar:
        for m in tar:
            n=PurePosixPath(m.name)
            if n.is_absolute() or ".." in n.parts or not n.parts or "\x00" in m.name:raise RuntimeError("unsafe archive name")
            name=str(n)
            if name in seen:raise RuntimeError("duplicate archive name")
            seen.add(name)
            counters["entries"]+=1
            if counters["entries"]>1000000:raise RuntimeError("archive count limit")
            if m.isreg():counters["regular_files"]+=1
            elif m.issym():
                counters["symlinks"]+=1
                t=PurePosixPath(m.linkname)
                if t.is_absolute() or ".." in t.parts:counters["unsafe_link_metadata"]+=1
            elif m.islnk():counters["hardlinks"]+=1
            elif not m.isdir():counters["other"]+=1
            if name=="opt/eunoia" or name.startswith("opt/eunoia/"):counters["eunoia_app_entries"]+=1
            if name.startswith(("opt/eunoia/data/","opt/eunoia/uploads/","var/backups/eunoia/")):counters["eunoia_data_entries"]+=1
            if name.startswith("var/lib/docker/volumes/"):counters["docker_volume_entries"]+=1
            if name.startswith(("srv/dsh-agent/","etc/systemd/system/dsh-","var/lib/dsh-agent/","opt/dsh-superagent/")):counters["dsh_entries"]+=1
    if not counters["entries"] or not counters["eunoia_app_entries"]:raise RuntimeError("expected app data missing")
    print(json.dumps(counters,sort_keys=True),flush=True)
if __name__=="__main__":
    try:main()
    except Exception:
        print("EUNOIA_ARCHIVE_VALIDATION_FAILED",file=sys.stderr);sys.exit(2)
