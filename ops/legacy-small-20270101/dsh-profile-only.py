import hashlib,io,json,os,stat,sys,tarfile
from pathlib import Path
p=Path("/srv/dsh-agent/.dsh/profiles/superagent/cordis.patch.yml")
st=p.lstat();assert stat.S_ISREG(st.st_mode) and not p.is_symlink() and 1<=st.st_size<=1024*1024
data=p.read_bytes();assert len(data)==st.st_size and hashlib.sha256(p.read_bytes()).digest()==hashlib.sha256(data).digest()
name="rootfs/srv/dsh-agent/.dsh/profiles/superagent/cordis.patch.yml"
man={"format":3,"source":"eunoia157","scope":"exact DSH active profile protected configuration reference; no executable code","entries":[{"name":name,"size":len(data),"sha256":hashlib.sha256(data).hexdigest()}],"runtime_config_reference_only":True}
with tarfile.open(fileobj=sys.stdout.buffer,mode="w|gz") as t:
 for n,b in [(name,data),("MANIFEST.json",json.dumps(man,sort_keys=True).encode())]:
  i=tarfile.TarInfo(n);i.mode=0o600;i.size=len(b);t.addfile(i,io.BytesIO(b))
