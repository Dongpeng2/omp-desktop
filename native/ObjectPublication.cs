using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

static partial class Mutation
{
    static void PublishObject(string[] request)
    {
        Require(request.Length == 9 && request[0] == "P1", "invalid");
        string root = Decode(request[1]), digest = request[6];
        string[] chain = request[2].Split(',');
        Require(chain.All(Identity) && Identity(request[3]) && Identity(request[4]) && Identity(request[8]), "invalid");
        Require(Regex.IsMatch(request[5], "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$") &&
            Regex.IsMatch(digest, "^[a-f0-9]{64}$"), "invalid");
        long size;
        Require(long.TryParse(request[7], NumberStyles.None, CultureInfo.InvariantCulture, out size) &&
            size.ToString(CultureInfo.InvariantCulture) == request[7], "invalid");
        string temp = digest + "." + request[5] + ".tmp";
        Require(root.Length + 6 + "checkpoint-staging".Length + temp.Length < 32767, "invalid");
        Barrier();
        using (var objects = new Location(root, "checkpoint-objects/" + digest, chain[chain.Length - 1], request[4], null, chain))
            objects.Publish(root, request[3], temp, request[8], size);
    }

    [DllImport("advapi32.dll")]
    static extern uint GetSecurityInfo(SafeFileHandle handle, int type, int fields, out IntPtr owner, out IntPtr group,
        out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll")]
    static extern int GetSecurityDescriptorLength(IntPtr descriptor);
    [DllImport("kernel32.dll")]
    static extern IntPtr LocalFree(IntPtr memory);

    static byte[] DirectoryPermissions(SafeFileHandle directory)
    {
        // Use the same Windows inheritance view as FileStream.GetAccessControl.
        // Raw NT descriptors of legacy directories can omit INHERITED_ACE.
        IntPtr owner, group, dacl, sacl, descriptor;
        Require(GetSecurityInfo(directory, 1, 7, out owner, out group, out dacl, out sacl, out descriptor) == 0, "denied");
        try
        {
            var bytes = new byte[GetSecurityDescriptorLength(descriptor)];
            Marshal.Copy(descriptor, bytes, 0, bytes.Length);
            return bytes;
        }
        finally { LocalFree(descriptor); }
    }

    [DllImport("advapi32.dll")]
    static extern void MapGenericMask(ref int mask, uint[] mapping);
    static readonly uint[] FileRights = { 0x120089, 0x120116, 0x1200a0, 0x1f01ff }; // read, write, execute, all

    // A move does not re-inherit security. Project the objects directory's inherited
    // policy onto a regular child file (no container or propagation flags).
    static List<GenericAce> ObjectAcl(byte[] permissions)
    {
        var expected = new List<GenericAce>();
        foreach (GenericAce ace in InheritedAcl(permissions))
        {
            Require(ace.AceType == AceType.AccessAllowed || ace.AceType == AceType.AccessDenied, "unsupported");
            if ((ace.AceFlags & AceFlags.ObjectInherit) == 0) continue;
            ace.AceFlags = AceFlags.Inherited;
            var known = (KnownAce)ace;
            int mask = known.AccessMask;
            MapGenericMask(ref mask, FileRights);
            known.AccessMask = mask;
            expected.Add(ace);
        }
        Require(expected.Count > 0, "unsupported");
        return expected;
    }

    sealed partial class Location
    {
        string CheckObject(FileStream file, string path, long size, List<GenericAce> expected)
        {
            string id = Check(file.SafeFileHandle, path, volume, new uint[13]);
            Require(file.Length == size, "conflict");
            var acl = InheritedAcl(file.GetAccessControl().GetSecurityDescriptorBinaryForm());
            Require(acl.Count == expected.Count, "denied");
            for (int i = 0; i < acl.Count; ++i) Require(acl[i].Equals(expected[i]), "denied");
            return id;
        }

        public void Publish(string root, string stagingId, string temp, string sourceId, long size)
        {
            const string stagingName = "checkpoint-staging";
            string stagingPath = @"\\?\" + root + "\\" + stagingName;
            string source = stagingPath + "\\" + temp, target = current + "\\" + Leaf;
            using (var staging = Open(stagingName, ReadDirectory | 0x20000, 3, 1, 1, directories[rootIndex]))
            {
                byte[] policy = DirectoryPermissions(Directory);
                var expected = ObjectAcl(policy);
                Action guard = () => {
                    CheckBoundary();
                    Require(Check(staging, stagingPath, volume) == stagingId, "conflict");
                    // The slot itself may have an explicit protected ACL; both children must inherit identically.
                    Require(policy.SequenceEqual(DirectoryPermissions(staging)) &&
                        policy.SequenceEqual(DirectoryPermissions(Directory)), "denied");
                };
                guard();
                using (var file = new FileStream(Open(temp, ReadFile, 0, 1, 0x40, staging), FileAccess.Read))
                {
                    Require(CheckObject(file, source, size, expected) == sourceId, "conflict");
                    VerifyBytes(file, Leaf);
                    guard();
                    Require(CheckObject(file, source, size, expected) == sourceId, "conflict");
                    Go("READY");
                    VerifyBytes(file, Leaf);
                    guard();
                    Require(CheckObject(file, source, size, expected) == sourceId, "conflict");
                    bool moved = TryRename(file, Leaf);
#if FAULT_AFTER_RENAME
                    if (moved) Go("RENAMED");
#endif
                    using (var existing = moved ? null : new FileStream(
                        Open(Leaf, 0x120089, 1, 1, 0x40, waitForPublisher: true), FileAccess.Read))
                    {
                        var published = existing ?? file;
                        string id = CheckObject(published, target, size, expected);
                        Require(moved ? id == sourceId : id != sourceId, "conflict");
                        Action verify = () => {
                            VerifyBytes(published, Leaf);
                            guard();
                            Require(CheckObject(published, target, size, expected) == id, "conflict");
                            // Reopen by name for identity and metadata without dropping the exclusive data handle.
                            using (var named = Open(Leaf, 0x100088, 7, 1, 0x40))
                                Require(Check(named, target, volume, new uint[13]) == id, "conflict");
                        };
                        verify();
                        Go("PUBLISHED " + id);
                        if (!moved) VerifyBytes(file, Leaf);
                        verify();
                        if (!moved)
                        {
                            Require(CheckObject(file, source, size, expected) == sourceId, "conflict");
                            Remove(file);
                        }
                    }
                }
            }
        }
    }
}
