using System;
using System.IO;
using System.Security.AccessControl;
using System.Security.Principal;

// 같은 프로세스에서 교체 전후를 대조하고 참·거짓만 내보낸다.
static class ModelRoleFilePolicy
{
    static int Main()
    {
        try
        {
            string path = Environment.GetEnvironmentVariable("TARGET");
            string kind = Environment.GetEnvironmentVariable("CASE");
            var sid = typeof(SecurityIdentifier);
            var acl = File.GetAccessControl(path);
            switch (kind)
            {
                case "plain": break;
                case "hidden":
                    File.SetAttributes(path, File.GetAttributes(path) | FileAttributes.Hidden);
                    break;
                case "explicit":
                    acl.AddAccessRule(new FileSystemAccessRule(acl.GetOwner(sid),
                        FileSystemRights.ReadAttributes, AccessControlType.Allow));
                    File.SetAccessControl(path, acl);
                    break;
                case "protected":
                    acl.SetAccessRuleProtection(true, true);
                    File.SetAccessControl(path, acl);
                    break;
                default: return 1;
            }
            var before = File.GetAccessControl(path);
            bool hidden = File.GetAttributes(path).HasFlag(FileAttributes.Hidden);
            bool hasRule = before.GetAccessRules(true, false, sid).Count > 0;
            Console.WriteLine(hidden == (kind == "hidden") &&
                hasRule == (kind == "explicit" || kind == "protected") &&
                before.AreAccessRulesProtected == (kind == "protected"));
            if (Console.ReadLine() != "check") return 1;
            var after = File.GetAccessControl(path);
            Console.WriteLine(before.GetOwner(sid).Equals(after.GetOwner(sid)));
            Console.WriteLine(before.GetSecurityDescriptorSddlForm(AccessControlSections.Access) ==
                after.GetSecurityDescriptorSddlForm(AccessControlSections.Access));
            Console.WriteLine(hidden == File.GetAttributes(path).HasFlag(FileAttributes.Hidden));
            return 0;
        }
        catch (Exception) { return 1; }
    }
}
