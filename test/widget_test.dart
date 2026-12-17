import 'package:firebase_auth_platform_interface/firebase_auth_platform_interface.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_core_platform_interface/test.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:odds_app/main.dart';
import 'package:odds_app/services/prefs_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _SignedOutAuth extends FirebaseAuthPlatform {
  @override
  FirebaseAuthPlatform delegateFor({required FirebaseApp app}) => this;

  @override
  FirebaseAuthPlatform setInitialValues({
    PigeonUserDetails? currentUser,
    String? languageCode,
  }) =>
      this;

  @override
  Stream<UserPlatform?> authStateChanges() => Stream.value(null);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setupFirebaseCoreMocks();

  setUpAll(() async {
    FirebaseAuthPlatform.instance = _SignedOutAuth();
    await Firebase.initializeApp();
  });

  testWidgets('O app abre na tela de login sem sessão', (tester) async {
    await tester.pumpWidget(const OddsApp());
    await tester.pumpAndSettle();

    expect(find.byType(MaterialApp), findsOneWidget);
    expect(find.text('Entrar'), findsOneWidget);
  });

  test('Remove a chave local antiga mesmo após a primeira migração', () async {
    SharedPreferences.setMockInitialValues({
      'gemini_key_migrated_v1': true,
      'gemini_api_key': 'fixture',
      'banca': 20.0,
    });

    await PrefsService.init();

    final prefs = await SharedPreferences.getInstance();
    expect(prefs.containsKey('gemini_api_key'), isFalse);
    expect(PrefsService.getBanca(), 20.0);
  });
}
