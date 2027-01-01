import hashlib,io,json,os,re,stat,subprocess,sys,tarfile
from pathlib import Path
root=Path("/srv/dsh-agent")
wrapper=root/".local/bin/gh-agent"
assert wrapper.is_file() and not wrapper.is_symlink() and wrapper.stat().st_size<=65536
text=wrapper.read_text(errors="strict")
# Verify dedicated config directory is actually referenced by deployed wrapper. Never execute or copy wrapper.
assert "GH_CONFIG_DIR" in text and ("/srv/dsh-agent/.config/gh-agent" in text or "$HOME/.config/gh-agent" in text or "${HOME}/.config/gh-agent" in text or "gh-agent" in text and ".config" in text)
p=root/".config/gh-agent/hosts.yml"
st=p.lstat();assert stat.S_ISREG(st.st_mode) and not p.is_symlink() and 1<=st.st_size<=65536 and not st.st_mode&0o007
data=p.read_bytes();assert len(data)==st.st_size and hashlib.sha256(p.read_bytes()).digest()==hashlib.sha256(data).digest()
assert b"github.com" in data
name="rootfs/srv/dsh-agent/.config/gh-agent/hosts.yml"
pkg=subprocess.run(["/usr/bin/dpkg-query","-W","-f=${Version}","gh"],capture_output=True,text=True,timeout=10)
ver=pkg.stdout.strip() if pkg.returncode==0 and re.fullmatch(r"[A-Za-z0-9_.:+~-]{1,100}",pkg.stdout.strip()) else None
paths=[p for p in ("/usr/bin/gh","/usr/local/bin/gh") if Path(p).is_file()]
meta={"dedicated_auth_path":str(p),"wrapper_path":str(wrapper),"wrapper_sha256":hashlib.sha256(wrapper.read_bytes()).hexdigest(),"gh_package_version":ver,"gh_binary_paths":paths,"credential_values_printed":False}
# Metadata included solely inside authenticated archive; no stdout except TAR stream.
man={"format":3,"source":"eunoia157","scope":"exact dedicated DSH GitHub auth data; no executable code","entries":[{"name":name,"size":len(data),"sha256":hashlib.sha256(data).hexdigest()}],"runtime_config_reference_only":True,"metadata":meta}
with tarfile.open(fileobj=sys.stdout.buffer,mode="w|gz") as t:
 for n,b in [(name,data),("MANIFEST.json",json.dumps(man,sort_keys=True).encode())]:
  i=tarfile.TarInfo(n);i.mode=0o600;i.size=len(b);t.addfile(i,io.BytesIO(b))
