// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "AsocSecurity",
    platforms: [.iOS(.v16)],
    products: [.library(name: "AsocSecurity", targets: ["AsocSecurity"])],
    dependencies: [.package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", from: "9.0.0")],
    targets: [
        .target(
            name: "AsocSecurity",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-swift-pm"),
                .product(name: "Cordova", package: "capacitor-swift-pm")
            ],
            path: "ios/Sources/AsocSecurity",
            swiftSettings: [.swiftLanguageMode(.v5)]
        )
    ]
)
