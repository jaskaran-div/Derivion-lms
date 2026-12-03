# Read-only server inspection

`deploy/inspect-server.sh` collects the facts needed to size nginx (HTTP/2) and PM2 cluster mode on the existing EC2
host: instance type, CPU, memory, disk, load, running services, nginx config, Redis memory, kernel limits, listening
ports, the deployed commit, and error counts.

## What it does and does not do

- **Changes nothing.** No restarts, no writes, no installs, no config edits. The only `sudo` calls read data:
  `nginx -T` (prints the config), `journalctl` (error counts), `du` (log sizes) and `awk` over the nginx access log.
- **The script is not copied to the server.** It is streamed over SSH to `bash` on the server, and its output comes back to
  your machine.
- **It hides secrets:**
  - `.env`: only `NODE_ENV`, `PORT`, `AWS_REGION`, `QUEUE_DRIVER`, `WORKER_INTERVAL_MS` and `CLIENT_URL` are printed;
    every other key is reported only as `set` or `unset`.
  - Database URL: host, port and query options only, never the username or password.
  - systemd units: `Environment=` values are replaced by `<hidden>`; so are `password=`, `secret=`, `token=` and `key=` values.
  - nginx: values of directives containing password/secret/token/api_key are hidden, and so are `Authorization`, `X-Api-Key`
    and `Cookie` header values.
  - PM2: name, mode, memory, CPU and restarts only; process environments are never read out.
  - Logs: sizes and counts only, no log lines (they can contain personal data).
- Checked locally: a dry run against the project's own `backend/.env` was compared with every secret value in it
  (database URL and password, JWT secrets, AWS keys, Razorpay, SMTP, integration secret). None appears in the output.

Runtime: about 10 seconds (it samples `vmstat` for 5 s).

## Before you start

- Run it from a network where SSH to the server works. Port 22 timed out from the development machine on 27 Nov and
  3 Dec, so use the network or machine you normally deploy from. Do not change the security group for this.
- Run it from the repository root (`C:\Users\dell\Desktop\derivion-lms`), so that `deploy\inspect-server.sh` resolves.
- Replace the key path below if your key is somewhere else.

## Windows PowerShell

PowerShell's own `<` redirection doesn't work with native programs, and its `>` writes UTF-16. Run the command through `cmd`,
which passes the file byte for byte:

```powershell
cd C:\Users\dell\Desktop\derivion-lms
cmd /c 'ssh -i C:\Users\dell\Downloads\isft-lms-key.pem ubuntu@3.25.147.4 "tr -d ''\r'' | bash -s" < deploy\inspect-server.sh > server-inspection.txt'
```

The doubled `''` is how PowerShell writes a single quote inside a single-quoted string. The server receives
`tr -d '\r' | bash -s`, which strips Windows line endings before running the script.

If OpenSSH refuses the key with `UNPROTECTED PRIVATE KEY FILE` or `bad permissions`, restrict the key file to your own
account. This changes only the local file's permissions:

```powershell
icacls C:\Users\dell\Downloads\isft-lms-key.pem /inheritance:r /grant:r "$($env:USERNAME):(R)"
```

## Git Bash

```bash
cd /c/Users/dell/Desktop/derivion-lms
ssh -i /c/Users/dell/Downloads/isft-lms-key.pem ubuntu@3.25.147.4 "tr -d '\r' | bash -s" < deploy/inspect-server.sh > server-inspection.txt
```

## WSL

WSL can't apply `chmod 600` to files on the Windows drive, so copy the key into the Linux home first:

```bash
mkdir -p ~/.ssh && cp /mnt/c/Users/dell/Downloads/isft-lms-key.pem ~/.ssh/ && chmod 600 ~/.ssh/isft-lms-key.pem
cd /mnt/c/Users/dell/Desktop/derivion-lms
ssh -i ~/.ssh/isft-lms-key.pem ubuntu@3.25.147.4 "tr -d '\r' | bash -s" < deploy/inspect-server.sh > server-inspection.txt
```

## Afterwards

1. Open `server-inspection.txt` and confirm it ends with `===== DONE (nothing was changed) =====`.
2. Look through it yourself before sharing it. It contains no secrets, but it does show hostnames, ports and the nginx
   config.
3. Share the file. It is not committed: delete it once the nginx/PM2 plan is agreed.

If the connection fails, the file will be empty or contain only an SSH error. Nothing will have run on the server.
