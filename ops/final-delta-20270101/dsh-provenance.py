import json,os,re,stat,subprocess
from pathlib import Path
def run(args):
 r=subprocess.run(args,capture_output=True,text=True,timeout=15)
 return r.stdout.strip() if r.returncode==0 else ""
def safe_path(s):return s if re.fullmatch(r"/[A-Za-z0-9_.@/-]{1,250}",s or "") else None
root="/srv/dsh-agent/repos/dsh-superagent"
git=["/usr/bin/git","--no-optional-locks","-c","core.hooksPath=/dev/null","-c","core.fsmonitor=false","-C",root]
head=run(git+["rev-parse","HEAD"]);branch=run(git+["symbolic-ref","--short","-q","HEAD"])
remote=run(git+["config","--local","--no-includes","--get","remote.origin.url"])
m=re.fullmatch(r"(?:https://(?:[^/@\s]+@)?github\.com/|git@github\.com:)([A-Za-z0-9_-]{1,80})/([A-Za-z0-9_.-]{1,100})",remote)
origin=(m.group(1)+"/"+m.group(2).removesuffix(".git")) if m else None
status=run(git+["status","--porcelain=v1","--untracked-files=normal"]);counts={}
for line in status.splitlines():
 k=line[:2]
 if re.fullmatch(r"[ MADRCU?!]{2}",k):counts[k]=counts.get(k,0)+1
unit="dsh-superagent.service"
def prop(k):return run(["/usr/bin/systemctl","show","-p",k,"--value",unit])
env_paths=re.findall(r"(/[A-Za-z0-9_.@/-]{1,250})\s*\(",prop("EnvironmentFiles"))
raw=prop("ExecStart")
exec_paths=[p for p in re.findall(r"(?:path=|argv\[\]=)(/[A-Za-z0-9_.@/-]{1,250})",raw) if safe_path(p)]
flags=sorted(set(re.findall(r"(?:^|\s)(--[a-zA-Z0-9-]{1,50})(?:\s|=|$)",raw)))
keys=[]
env=Path("/srv/dsh-agent/.dsh/.env")
if env.is_file() and not env.is_symlink() and env.stat().st_size<65536:
 for line in env.read_text(errors="replace").splitlines():
  mm=re.match(r"^\s*(?:export\s+)?([A-Z_][A-Z0-9_]{0,80})\s*=",line)
  if mm:keys.append(mm.group(1))
tool=Path("/opt/dsh-toolchain/bin/dsh")
tool_info={"exists":tool.exists(),"symlink":tool.is_symlink()}
if tool.is_symlink():tool_info["target"]=safe_path(os.readlink(tool)) or "relative-or-unusual-target"
if tool.is_file():
 with tool.open("rb") as f:magic=f.read(16)
 tool_info["file_type"]="ELF" if magic.startswith(b"\x7fELF") else "script" if magic.startswith(b"#!") else "other"
 tool_info["bytes"]=tool.stat().st_size
 dpkg=run(["/usr/bin/dpkg-query","-S",str(tool)])
 if dpkg:
  pkg=dpkg.split(":",1)[0];tool_info["package"]=pkg if re.fullmatch(r"[A-Za-z0-9_.+-]{1,80}",pkg) else None
units=run(["/usr/bin/systemctl","list-units","--all","--no-legend","--plain"])
dsh_units=[]
for line in units.splitlines():
 parts=line.split()
 if len(parts)>=4 and "dsh" in parts[0].lower() and re.fullmatch(r"[A-Za-z0-9_.@-]+\.(?:service|timer|socket)",parts[0]):dsh_units.append({"unit":parts[0],"load":parts[1],"active":parts[2],"sub":parts[3]})
ports=[]
for line in run(["/usr/bin/ss","-ltnpH"]).splitlines():
 cols=line.split()
 if len(cols)<5:continue
 try:port=int(cols[3].rsplit(":",1)[1])
 except Exception:continue
 for num in set(re.findall(r"pid=([0-9]+)",line)):
  try:
   cg=(Path("/proc")/num/"cgroup").read_text()
   if "dsh-superagent.service" in cg:ports.append(port)
  except Exception:pass
print(json.dumps({"source":"eunoia157","service":unit,"active":run(["/usr/bin/systemctl","is-active",unit]),"repo_head":head if re.fullmatch(r"[0-9a-f]{40}",head) else None,"branch":branch if re.fullmatch(r"[A-Za-z0-9_./-]{1,150}",branch) else None,"github_origin":origin,"git_status_counts":counts,"toolchain":tool_info,"working_directory":safe_path(prop("WorkingDirectory")),"environment_file_paths":env_paths,"exec_path_only":exec_paths,"exec_flag_names_only":flags,"dsh_env_key_names":sorted(set(keys)),"units":dsh_units,"listen_ports":sorted(set(ports)),"secret_values_printed":False,"old_code_not_executed":True},sort_keys=True))

packages=[]
rootp=Path(root)
resolved=tool.resolve()
for q in [rootp/"package.json",rootp/"pyproject.toml",resolved.parent/"package.json",resolved.parent.parent/"package.json",resolved.parent.parent.parent/"package.json",Path("/opt/dsh-toolchain/package.json")]:
 if q.suffix!=".json" or not q.is_file() or q.is_symlink() or q.stat().st_size>1024*1024:continue
 try:
  raw=json.loads(q.read_text());name=raw.get("name");version=raw.get("version");repo=raw.get("repository");repo=repo.get("url") if isinstance(repo,dict) else repo
  if isinstance(repo,str):
   m=re.search(r"github\.com[:/]([A-Za-z0-9_.-]{1,80})/([A-Za-z0-9_.-]{1,100})",repo);repo=(m.group(1)+"/"+m.group(2).removesuffix(".git")) if m else None
  else:repo=None
  packages.append({"path":safe_path(str(q)),"name":name if isinstance(name,str) and re.fullmatch(r"[A-Za-z0-9_@/.-]{1,100}",name) else None,"version":version if isinstance(version,str) and re.fullmatch(r"[0-9A-Za-z_.+-]{1,80}",version) else None,"github_repository":repo})
 except Exception:pass
print(json.dumps({"source":"eunoia157","package_metadata_only":True,"repo_dotgit_present":(rootp/".git").exists(),"resolved_toolchain_path":safe_path(str(resolved)),"packages":packages},sort_keys=True))

import hashlib
hashes={}
for rel in ("package.json","pnpm-lock.yaml","src/executor/dsh.ts","README.md"):
 q=rootp/rel
 if q.is_file() and not q.is_symlink() and q.stat().st_size<10*1024**2:
  hashes[rel]=hashlib.sha256(q.read_bytes()).hexdigest()
manifest=json.loads((rootp/"package.json").read_text())
manager=manifest.get("packageManager");engines=manifest.get("engines",{})
profiles=Path("/srv/dsh-agent/.dsh/profiles");profile_names=[]
if profiles.is_dir() and not profiles.is_symlink():
 for p in profiles.iterdir():
  if re.fullmatch(r"[A-Za-z0-9_.-]{1,50}",p.name):profile_names.append({"name":p.name,"is_dir":p.is_dir() and not p.is_symlink(),"is_file":p.is_file() and not p.is_symlink()})
print(json.dumps({"source":"eunoia157","hash_metadata_only":True,"hashes":hashes,"package_manager":manager if isinstance(manager,str) and re.fullmatch(r"[A-Za-z0-9@_.+-]{1,100}",manager) else None,"node_engine":engines.get("node") if isinstance(engines.get("node"),str) and re.fullmatch(r"[A-Za-z0-9.*<>=~^| -]{1,100}",engines["node"]) else None,"profile_names":profile_names},sort_keys=True))
