import Capacitor
import CoreLocation
import Foundation
import LocalAuthentication
import Security

/// The bridge web/security-kit looks for. The key lives in the Secure Enclave and signs only after Face ID,
/// Touch ID or the passcode. Errors carry a code: declined, unavailable, lost, fail, denied, timeout.
/// The app's Info.plist needs NSFaceIDUsageDescription, NSLocationWhenInUseUsageDescription and, for the web
/// face and voice checks, NSCameraUsageDescription and NSMicrophoneUsageDescription.
@objc(AsocSecurityPlugin)
public class AsocSecurityPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AsocSecurityPlugin"
    public let jsName = "AsocSecurity"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "deviceSupport", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "createKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sign", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getFix", returnType: CAPPluginReturnPromise)
    ]

    private var readers: [UUID: LocationReader] = [:]

    @objc func deviceSupport(_ call: CAPPluginCall) {
        let context = LAContext()
        let available = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
        var kind = "none"
        if available {
            _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
            switch context.biometryType {
            case .faceID: kind = "face-id"
            case .touchID: kind = "touch-id"
            default: kind = "passcode"
            }
        }
        call.resolve(["available": available, "kind": kind])
    }

    private func tag(_ keyId: String) -> Data { Data("asoc.device.\(keyId)".utf8) }

    private func remove(_ keyId: String) {
        SecItemDelete([kSecClass: kSecClassKey, kSecAttrApplicationTag: tag(keyId)] as CFDictionary)
    }

    /// DER header of a P-256 public key; the 65-byte point follows it (SPKI, what WebCrypto and servers read).
    private static let spkiHeader: [UInt8] = [
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01,
        0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00
    ]

    @objc func createKey(_ call: CAPPluginCall) {
        guard let keyId = call.getString("keyId") else { return call.reject("keyId is needed", "fail") }
        remove(keyId)
        // .biometryCurrentSet would drop the key when a face or finger is added; .userPresence also allows the passcode.
        guard let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, [.privateKeyUsage, .userPresence], nil
        ) else { return call.reject("No key could be made", "unavailable") }
        let attributes: [CFString: Any] = [
            kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits: 256,
            kSecAttrTokenID: kSecAttrTokenIDSecureEnclave,
            kSecPrivateKeyAttrs: [
                kSecAttrIsPermanent: true,
                kSecAttrApplicationTag: tag(keyId),
                kSecAttrAccessControl: access
            ] as [CFString: Any]
        ]
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, nil),
              let publicKey = SecKeyCopyPublicKey(key),
              let point = SecKeyCopyExternalRepresentation(publicKey, nil) as Data? else {
            return call.reject("No key could be made", "unavailable")
        }
        var spki = Data(Self.spkiHeader)
        spki.append(point)
        call.resolve(["publicKey": spki.base64EncodedString(), "hardware": "secure-hardware"])
    }

    @objc func sign(_ call: CAPPluginCall) {
        guard let keyId = call.getString("keyId"), let text = call.getString("challenge"),
              let challenge = Data(base64Encoded: text) else { return call.reject("keyId and challenge are needed", "fail") }
        let context = LAContext()
        context.localizedReason = call.getString("title") ?? "Confirm it is you"
        DispatchQueue.global(qos: .userInitiated).async {
            var item: CFTypeRef?
            let query: [CFString: Any] = [
                kSecClass: kSecClassKey,
                kSecAttrApplicationTag: self.tag(keyId),
                kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
                kSecReturnRef: true,
                kSecUseAuthenticationContext: context
            ]
            guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let found = item else {
                return call.reject("The key is gone", "lost")
            }
            var error: Unmanaged<CFError>?
            let key = found as! SecKey
            guard let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, challenge as CFData, &error) as Data? else {
                let code = error.map { CFErrorGetCode($0.takeRetainedValue()) } ?? 0
                let declined = code == LAError.userCancel.rawValue || code == LAError.systemCancel.rawValue
                    || code == LAError.appCancel.rawValue || code == Int(errSecUserCanceled)
                return call.reject("The unlock did not happen", declined ? "declined" : "fail")
            }
            call.resolve(["signature": signature.base64EncodedString()])
        }
    }

    @objc func deleteKey(_ call: CAPPluginCall) {
        if let keyId = call.getString("keyId") { remove(keyId) }
        call.resolve()
    }

    @objc func getFix(_ call: CAPPluginCall) {
        let high = call.getBool("highAccuracy") ?? true
        let seconds = Double(call.getInt("timeoutMs") ?? 10_000) / 1000
        DispatchQueue.main.async {
            let id = UUID()
            let reader = LocationReader(high: high) { [weak self] result in
                call.resolve(result)
                self?.readers[id] = nil
            }
            self.readers[id] = reader
            reader.start(timeout: seconds)
        }
    }
}

/// One reading, then done. Made and used on the main thread.
private final class LocationReader: NSObject, CLLocationManagerDelegate {
    private let manager = CLLocationManager()
    private var done: (([String: Any]) -> Void)?
    private var asked = false
    private var seconds = 10.0

    init(high: Bool, done: @escaping ([String: Any]) -> Void) {
        self.done = done
        super.init()
        manager.desiredAccuracy = high ? kCLLocationAccuracyBest : kCLLocationAccuracyHundredMeters
        manager.delegate = self
    }

    func start(timeout: Double) {
        seconds = timeout
        // A permission prompt nobody answers still ends, but a slow reader is given time.
        DispatchQueue.main.asyncAfter(deadline: .now() + 120) { [weak self] in self?.finish(["error": "timeout"]) }
        answer()
    }

    private func answer() {
        switch manager.authorizationStatus {
        case .notDetermined: manager.requestWhenInUseAuthorization()
        case .denied, .restricted: finish(["error": "denied"])
        default:
            if !asked {
                asked = true
                DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in self?.finish(["error": "timeout"]) }
                manager.requestLocation()
            }
        }
    }

    private func finish(_ result: [String: Any]) {
        guard let done = done else { return }
        self.done = nil
        manager.delegate = nil
        done(result)
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) { if done != nil { answer() } }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let l = locations.last, l.horizontalAccuracy >= 0 else { return finish(["error": "unavailable"]) }
        finish(["fix": [
            "lat": l.coordinate.latitude,
            "lng": l.coordinate.longitude,
            "accuracyM": l.horizontalAccuracy,
            "atMs": Int(l.timestamp.timeIntervalSince1970 * 1000),
            // True for locations simulated in software; a jailbroken phone can hide that.
            "mock": l.sourceInformation?.isSimulatedBySoftware ?? false
        ] as [String: Any]])
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        finish(["error": (error as? CLError)?.code == .denied ? "denied" : "unavailable"])
    }
}
