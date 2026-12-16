const fs=require("fs");const cp=require("child_process");
const p=cp.execSync("readlink -f $(which droid); ls /usr/local/lib/node_modules/@factory 2>&1").toString();console.log(p);
const bin=cp.execSync("find /usr/local/lib/node_modules/@factory -name droid -type f | head -3").toString().trim().split("\n")[0];
console.log("bin="+bin+" size="+fs.statSync(bin).size);
const b=fs.readFileSync(bin).toString("latin1");
const names=new Set(b.match(/FACTORY_[A-Z0-9_]{3,40}/g)||[]);
console.log([...names].sort().join(" "));
const hosts=new Set(b.match(/https?:\/\/[a-z0-9.-]*factory\.(?:ai|com)[a-z0-9./_-]*/g)||[]);
console.log("HOSTS "+[...hosts].sort().slice(0,40).join(" "));
