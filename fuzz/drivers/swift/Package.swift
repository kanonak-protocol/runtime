// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "kanonak-fuzz-driver",
    platforms: [.macOS(.v13)],
    dependencies: [.package(name: "kanonak-runtime", path: "../../..")],
    targets: [
        .executableTarget(
            name: "Driver",
            dependencies: [
                .product(name: "KanonakCanonical", package: "kanonak-runtime"),
                .product(name: "KanonakCodec", package: "kanonak-runtime"),
                .product(name: "KanonakExpression", package: "kanonak-runtime"),
                .product(name: "KanonakWire", package: "kanonak-runtime"),
            ]
        ),
    ]
)
