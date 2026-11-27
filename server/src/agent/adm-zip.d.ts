// Minimal ambient declarations for adm-zip (no @types/adm-zip installed;
// the package ships no types). Kept narrow on purpose.
declare module 'adm-zip' {
  const AdmZip: any;
  export default AdmZip;
}
