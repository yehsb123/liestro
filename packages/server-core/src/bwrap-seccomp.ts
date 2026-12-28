/**
 * The filter for system calls that a bubblewrap worker gets. Docker brings its own; bubblewrap has
 * none unless it is given one. This is a list of what is refused, so it is not as strict as
 * Docker's list of what is allowed. It covers what widens the way to the kernel: namespaces,
 * mounts, modules, keys, bpf, io_uring, vsock and looking into other processes.
 */

type Arch = { audit: number; socket: number; clone: number; clone3: number; unshare: number; chroot: number; x32: boolean; refused: readonly number[] };

/** The same numbers on every architecture: io_uring, the new mount calls, pidfd_getfd, mount_setattr, quotactl_fd. */
const REFUSED_EVERYWHERE = [425, 426, 427, 428, 429, 430, 431, 432, 433, 438, 442, 443];

const ARCHS: Partial<Record<string, Arch>> = {
  x64: {
    audit: 0xc000003e,
    socket: 41,
    clone: 56,
    clone3: 435,
    unshare: 272,
    chroot: 161,
    x32: true,
    refused: [
      101, // ptrace
      103, // syslog
      153, 155, 161, 163, 164, 165, 166, // vhangup, pivot_root, chroot, acct, settimeofday, mount, umount2
      167, 168, 169, 170, 171, 172, 173, // swapon, swapoff, reboot, sethostname, setdomainname, iopl, ioperm
      175, 176, 179, 212, 227, // init_module, delete_module, quotactl, lookup_dcookie, clock_settime
      246, 248, 249, 250, 272, // kexec_load, add_key, request_key, keyctl, unshare
      298, 300, 303, 304, 305, // perf_event_open, fanotify_init, name_to_handle_at, open_by_handle_at, clock_adjtime
      308, 310, 311, 313, 320, 321, 323, // setns, process_vm_readv/writev, finit_module, kexec_file_load, bpf, userfaultfd
    ],
  },
  arm64: {
    audit: 0xc00000b7,
    socket: 198,
    clone: 220,
    clone3: 435,
    unshare: 97,
    chroot: 51,
    x32: false,
    refused: [
      117, // ptrace
      116, // syslog
      58, 41, 51, 89, 170, 40, 39, // vhangup, pivot_root, chroot, acct, settimeofday, mount, umount2
      224, 225, 142, 161, 162, // swapon, swapoff, reboot, sethostname, setdomainname
      105, 106, 60, 18, 112, // init_module, delete_module, quotactl, lookup_dcookie, clock_settime
      104, 217, 218, 219, 97, // kexec_load, add_key, request_key, keyctl, unshare
      241, 262, 264, 265, 266, // perf_event_open, fanotify_init, name_to_handle_at, open_by_handle_at, clock_adjtime
      268, 270, 271, 273, 294, 280, 282, // setns, process_vm_readv/writev, finit_module, kexec_file_load, bpf, userfaultfd
    ],
  },
};

const LOAD = 0x20;
const IF_EQUAL = 0x15;
const IF_AT_LEAST = 0x35;
const IF_ANY_BIT = 0x45;
const RETURN = 0x06;

const ALLOW = 0x7fff0000;
const KILL = 0x80000000;
const EPERM = 0x00050000 | 1;
const ENOSYS = 0x00050000 | 38;

const NUMBER_AT = 0;
const ARCH_AT = 4;
const FIRST_ARGUMENT_AT = 16;
/** Every CLONE_NEW* flag clone takes. */
const NEW_NAMESPACE = 0x7e020000;
/** A user, a pid and a network namespace: what Chromium locks the processes of a page into. */
const CHROMIUM_NAMESPACES = 0x70000000;
const X32_BIT = 0x40000000;
/** Sockets to the machine that runs this one, or to its other guests. A network namespace does not cover them. */
const AF_VSOCK = 40;

/**
 * The filter as the kernel reads it, or undefined for an architecture there is none for.
 *
 * `chromium` lets through what Chromium's own sandbox is made of, those three namespaces and chroot, and
 * nothing else. That opens more of the kernel to the worker, and in return a page that takes over its
 * process is still locked in. It must never be the filter of a worker that runs other people's code.
 */
export function seccompFilter(arch: string = process.arch, kind: "default" | "chromium" = "default"): Buffer | undefined {
  const target = ARCHS[arch];
  if (!target) return undefined;
  const chromium = kind === "chromium";
  const namespaces = chromium ? NEW_NAMESPACE - CHROMIUM_NAMESPACES : NEW_NAMESPACE;
  const refused = target.refused.filter((number) => !chromium || (number !== target.unshare && number !== target.chroot));
  // code, how many to skip if true, how many to skip if false, value
  const program: [number, number, number, number][] = [
    [LOAD, 0, 0, ARCH_AT],
    [IF_EQUAL, 1, 0, target.audit],
    [RETURN, 0, 0, KILL],
    [LOAD, 0, 0, NUMBER_AT],
  ];
  if (target.x32) program.push([IF_AT_LEAST, 0, 1, X32_BIT], [RETURN, 0, 0, EPERM]);
  for (const number of [...refused, ...REFUSED_EVERYWHERE]) {
    program.push([IF_EQUAL, 0, 1, number], [RETURN, 0, 0, EPERM]);
  }
  // its flags are behind a pointer, where a filter cannot look; libc goes back to clone
  program.push([IF_EQUAL, 0, 1, target.clone3], [RETURN, 0, 0, ENOSYS]);
  program.push(
    [IF_EQUAL, 0, 4, target.socket],
    [LOAD, 0, 0, FIRST_ARGUMENT_AT],
    [IF_EQUAL, 0, 1, AF_VSOCK],
    [RETURN, 0, 0, EPERM],
    [RETURN, 0, 0, ALLOW],
  );
  // both take their flags as the first argument
  for (const number of chromium ? [target.unshare, target.clone] : [target.clone]) {
    program.push(
      [IF_EQUAL, 0, 4, number],
      [LOAD, 0, 0, FIRST_ARGUMENT_AT],
      [IF_ANY_BIT, 0, 1, namespaces],
      [RETURN, 0, 0, EPERM],
      [RETURN, 0, 0, ALLOW],
    );
  }
  program.push([RETURN, 0, 0, ALLOW]);

  const bytes = Buffer.alloc(program.length * 8);
  program.forEach(([code, ifTrue, ifFalse, value], i) => {
    bytes.writeUInt16LE(code, i * 8);
    bytes.writeUInt8(ifTrue, i * 8 + 2);
    bytes.writeUInt8(ifFalse, i * 8 + 3);
    bytes.writeUInt32LE(value, i * 8 + 4);
  });
  return bytes;
}
